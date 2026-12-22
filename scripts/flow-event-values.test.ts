// Issue #460: a flow email filled with the values of the event that started
// the run, end to end on a kernel. The plugin "evf-p" emits "evf-p.booked"
// about a contact, declaring the values topic (text), link (url), seats
// (number) and ref (text, one it makes itself: ownValues), and keeps a flow
// on that event.
// - refused at the ask: a name the event does not declare, a url in the
//   html's text, a text as a link's address; nothing queued;
// - the card (and the app's view of it) and the approve summary name each
//   value in plain words and say who typed them;
// - a text value goes in as plain text with its web address removed, the
//   subject on one line; a url is the link's address, tracked; both reach
//   the email after a wait too (the run keeps the event);
// - an event without the url drops the link and keeps its text;
// - A2: the event is one a visitor can cause, so a subject may show only
//   the value the plugin makes itself (ref); topic in a subject is refused
//   at the ask, and the install card names ref.
// - #472: an upgrade that stops marking ref as its own: the update card says
//   so, and the approved flow's subject falls back from then on.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { approvalProblems, bundleView, itemSendParts } from "../src/shell/approvals.ts";
import { textContent } from "../src/shell/vdom.ts";
import type { Flow } from "../contract/v0/flow.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, PROBE_ACTIONS, setBusiness, type Session } from "./kit.ts";

const ORIGIN = "https://go.example.com";
const P = "evf-p";
const EVENT = `${P}.booked`;
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function plugin(own: string[] = ["ref"], version = "1.0.0"): Record<string, string> {
  const b = bundle({ name: P, scopes: ["gate.send", "crm.contacts.read", "events.emit", "store.write"], actions: PROBE_ACTIONS });
  const m = JSON.parse(b["manifest.json"]);
  m.events = {
    emits: [
      {
        type: EVENT,
        description: "A booking was made.",
        payloadSchema: { type: "object", required: ["contactId"], properties: { contactId: { type: "string" } } },
        readScopes: ["crm.contacts.read"],
        contact: "contactId",
        data: { topic: "text", link: "url", seats: "number", ref: "text" },
        // The booking reference the plugin makes itself: a subject may show it.
        ...(own.length ? { ownValues: own } : {}),
      },
    ],
  };
  m.version = version;
  const MAIL = [
    { name: "subject", title: "Subject", type: "text", required: true },
    { name: "html", title: "HTML", type: "longtext", required: true },
    { name: "text", title: "Text", type: "longtext", required: true },
  ];
  m.store = {
    kinds: [
      {
        name: "flow",
        title: "Flow",
        plural: "Flows",
        fields: [
          { name: "trigger", title: "Trigger", type: "json", required: true },
          { name: "flow", title: "Flow", type: "json", required: true },
        ],
        approval: { purpose: "marketing", card: { fields: ["trigger"] }, on: { event: EVENT, filter: "trigger" }, flow: "flow" },
      },
      { name: "template", title: "Template", plural: "Templates", fields: MAIL },
    ],
  };
  b["manifest.json"] = JSON.stringify(m, null, 2);
  return b;
}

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
const card = async (id: string) => (await A.get(`/approvals/${id}`, owner)).body.approval;
async function until<T>(what: string, fn: () => Promise<T | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
type Out = { subject: string; html: string; text: string };
const mails = async (to: string): Promise<Out[]> =>
  ((await k.get(`/test/fake-core/log?plugin=${P}`)).body.entries as { binding: string; args: any[] }[])
    .filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to)
    .map((e) => ({ subject: e.args[0].message?.subject ?? e.args[0].subject, html: e.args[0].html, text: e.args[0].text }));

let n = 0;
async function template(subject: string, html: string, text: string) {
  return (await stubOk("STORE", "save", [`${P}.template`, { name: `T${++n}`, data: { subject, html, text } }])).id as string;
}
async function ask(flow: Flow) {
  const item = (await stubOk("STORE", "save", [`${P}.flow`, { name: `F${++n}`, data: { trigger: "*", flow } }])).id as string;
  return { item, r: await stub("GATE", "ask", [{ item }]) };
}
const oneEmail = (tpl: string): Flow => ({ steps: [{ id: "first", send: { template: tpl }, next: "done" }, { id: "done", end: true }] });
async function contact(email: string) {
  const r = await A.post("/contacts", { name: "Ann Example", email }, owner);
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  await k.post("/test/consent/seed", { contactId: r.body.contact.id });
  return r.body.contact.id as string;
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN, TEST_TIME_SCALE: "43200" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const res = await k.post("/test/plugins/install", { bundle: plugin() });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
});

after(async () => {
  await k?.stop();
});

const HTML = '<p>Hi {{first_name|there}}, about {{event.topic|your booking}}.</p><p><a href="{{event.link}}">See your booking</a></p><p>Seats: {{event.seats|some}}</p>';
const TEXT = "About {{event.topic|your booking}}.\nSee it: {{event.link|(no link)}}\nSeats: {{event.seats|some}}";

describe("flow emails with the starting event's values (issue #460)", () => {
  let approvalId = "";
  let flowItem = "";

  test("refused at the ask: an undeclared name, a url in text, a text as an address; nothing queued", async () => {
    const cases: [string, string, RegExp][] = [
      ["Hi", "<p>{{event.coupon}}</p>", /\{\{event\.coupon\}\} is not a value the event evf-p\.booked carries; it carries \{\{event\.topic\}\} \(text\), \{\{event\.link\}\} \(url\), \{\{event\.seats\}\} \(number\), \{\{event\.ref\}\} \(text\)/],
      ["About {{event.topic}}", "<p>x</p>", /\{\{event\.topic\}\} cannot go in the subject: whoever caused the evf-p\.booked event \(a website visitor, for example\) may have typed it.*ownValues/],
      ["Hi", "<p>Go to {{event.link}}</p>", /\{\{event\.link\}\} is a web address; in the html it may stand only as the whole quoted href/],
      ["Hi", '<a href="{{event.topic}}">x</a>', /\{\{event\.topic\}\} is text, so it cannot be a link's or an image's address/],
      ["{{event.link}}", "<p>x</p>", /cannot go in the subject/],
      ["Hi", '<a href="https://example.com/{{event.topic}}">x</a>', /\{\{event\.topic\}\} is in href, but not as its whole value/],
    ];
    for (const [subject, html, why] of cases) {
      const { item, r } = await ask(oneEmail(await template(subject, html, "t")));
      assert.equal(r.ok, false, html);
      assert.match(r.error!, why);
      assert.equal(await stubOk("GATE", "status", [item]), null);
    }
  });

  test("the install card names the values the plugin makes itself", () => {
    const view = textContent(bundleView(null, plugin()));
    assert.ok(view.includes("Event values it makes itself") && view.includes("evf-p.booked: values this plugin makes itself: ref"), view);
    // Issue #472: the owner is told whose word this rests on.
    assert.ok(view.includes("You are trusting this plugin's word: if it passes on what a visitor typed, that text can appear in an email's subject."), view);
  });

  test("the card names each value in plain words and says who typed them", async () => {
    const first = await template("About {{event.ref|your booking}}", HTML, TEXT);
    const later = await template("Reminder: {{event.ref}}", '<p>Still on for {{event.topic|it}}? <a href="{{event.link}}">Open</a></p>', "Still on for {{event.topic|it}}? {{event.link}}");
    const { item, r } = await ask({ steps: [{ id: "first", send: { template: first }, next: "pause" }, { id: "pause", wait: "1 day", next: "again" }, { id: "again", send: { template: later }, next: "done" }, { id: "done", end: true }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    approvalId = r.value.approvalId;
    flowItem = item;
    const c = await card(approvalId);
    assert.deepEqual(c.payload.flow.events, { topic: "text", link: "url", seats: "number", ref: "text" });
    assert.deepEqual(c.payload.flow.ownValues, ["ref"]);
    assert.deepEqual(approvalProblems(c), []);
    const parts = itemSendParts(approvalId, c.payload);
    const view = [parts.lead, ...parts.panels].map((p) => textContent(p)).join("\n");
    for (const words of ["Values from the event that started the run", "{{event.topic}}: the text the event carries as topic", "{{event.link}}: the link the event carries as link", "{{event.seats}}: the number the event carries as seats", "{{event.ref}}: the text the event carries as ref (made by the plugin that emits the event, so a subject may use it)", "Whoever caused the event (a website visitor, for example) typed them"]) assert.ok(view.includes(words), `${words}\n---\n${view}`);
    // A wrong shape is not shown as if it were fine.
    assert.match(approvalProblems({ ...c, payload: { ...c.payload, flow: { ...c.payload.flow, events: { topic: "text" } } } }).join("\n"), /event values its emails use/);
    const d = await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
    assert.equal(d.status, 200, JSON.stringify(d.body));
  });

  test("a text and a url value fill both emails, the second after a wait; the text is inert, the link tracked", async () => {
    const to = `ev1-${process.pid % 1000}@example.com`;
    const contactId = await contact(to);
    await sleep(1100);
    await stubOk("EVENTS", "emit", [EVENT, { contactId, data: { topic: "Tom's <b>party</b>\nsee https://evil.example.com/x", link: "https://example.com/b/1?x=1&y=2", seats: 4, ref: "B-1042" } }]);
    const [one, two] = await until("both emails", async () => {
      const got = await mails(to);
      return got.length >= 2 ? got : null;
    });
    assert.equal(one.subject, "About B-1042", "the plugin's own value; the typed topic never");
    assert.ok(one.html.includes("about Tom&#39;s &#60;b&#62;party&#60;/b&#62; see [link removed].") && !one.html.includes("evil"), one.html);
    assert.ok(one.html.includes("<p>Seats: 4</p>"), one.html);
    const href = /<a href="([^"]+)">See your booking/.exec(one.html)![1];
    assert.ok(href.startsWith(`${ORIGIN}/_os/c/`), href);
    const r = (await k.post("/test/public-loopback", { path: new URL(href).pathname, method: "GET", headers: {} })).body;
    assert.equal(r.status, 302);
    assert.equal(new Map(r.headers as [string, string][]).get("location"), "https://example.com/b/1?x=1&y=2");
    assert.ok(one.text.includes("About Tom's <b>party</b> see [link removed].") && one.text.includes("Seats: 4"), one.text);
    // After the wait: the same values, from the event the run keeps.
    assert.equal(two.subject, "Reminder: B-1042");
    assert.ok(/Still on for Tom&#39;s &#60;b&#62;party&#60;\/b&#62; see \[link removed\]\? <a href="[^"]+\/_os\/c\/[^"]+">Open<\/a>/.test(two.html), two.html);
  });

  test("an event without the link: the link is left out, its text kept; the fallbacks fill in", async () => {
    const to = `ev2-${process.pid % 1000}@example.com`;
    const contactId = await contact(to);
    await stubOk("EVENTS", "emit", [EVENT, { contactId, data: { topic: "Pottery" } }]);
    const [one] = await until("the first email", async () => {
      const got = await mails(to);
      return got.length >= 1 ? got : null;
    });
    assert.ok(one.html.startsWith("<p>Hi Ann, about Pottery.</p><p>See your booking</p><p>Seats: some</p>"), one.html);
    assert.equal(one.subject, "About your booking", "no ref: the fallback");
    assert.ok(one.text.includes("See it: (no link)"), one.text);
  });

  test("a url with a user name or password is missing: the link is left out, the fallback fills the text", async () => {
    const to = `ev3-${process.pid % 1000}@example.com`;
    const contactId = await contact(to);
    await stubOk("EVENTS", "emit", [EVENT, { contactId, data: { topic: "Pottery", link: "https://bank.example@evil.example/x" } }]);
    const [one] = await until("the first email", async () => {
      const got = await mails(to);
      return got.length >= 1 ? got : null;
    });
    assert.ok(one.html.startsWith("<p>Hi Ann, about Pottery.</p><p>See your booking</p>"), one.html);
    assert.ok(!/evil/.test(one.html + one.text) && one.text.includes("See it: (no link)"), one.text);
  });

  // Issue #472: the send checks the emitter's manifest as it is now, not only
  // the list frozen at the ask. Last, as it upgrades the plugin.
  test("an upgrade that stops marking ref as its own: the update card says so, and the approved subject falls back", async () => {
    const next = plugin([], "1.1.0");
    const view = textContent(bundleView(plugin(), next));
    assert.ok(view.includes("evf-p.booked: ref no longer marked as its own"), view);
    assert.ok(!view.includes("You are trusting this plugin's word"), "nothing marked as its own any more");
    const up = await k.post(`/test/plugins/${P}/upgrade`, { bundle: next });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    const ok = await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await stubOk("GATE", "status", [flowItem])).state, "active", "the flow's approval holds");
    const to = `ev4-${process.pid % 1000}@example.com`;
    const contactId = await contact(to);
    await stubOk("EVENTS", "emit", [EVENT, { contactId, data: { topic: "Pottery", ref: "B-2001" } }]);
    const [one] = await until("the first email", async () => {
      const got = await mails(to);
      return got.length >= 1 ? got : null;
    });
    assert.equal(one.subject, "About your booking", "no longer the plugin's own: the fallback");
  });
});
