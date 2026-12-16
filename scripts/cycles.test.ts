// Issue #322: cycle detection end to end on a kernel (docs/kernel.md
// section 12, "Event loops"). Any event may fire any item, a plugin's own
// included; the kernel keeps each event's lineage (the items run or sent,
// and for whom, on its cause chain) through tag steps, message.sent timeline
// entries and the engagement with an email, and refuses only a run or send
// of item X to person P when X|P is already on it:
// - a flow on its own plugin's email.delivered sends once per person per
//   triggering event, and never again from its own email;
// - item A's click starts item B;
// - two plugins' flows that tag each other back stop after one round;
// - a flow on message.sent timeline entries runs for another item's email,
//   never for its own.
// Each refusal leaves one flow.cycle line in the plugin's log, which is also
// the sign that the event that would have looped was delivered.
// (The in-flow "go back" loop running to its max is in
// scripts/automation-flows.test.ts; the Owner's ceiling in
// scripts/trigger-catalogue.test.ts.)
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { signProviderBody } from "../worker/kernel/suppression.ts";
import type { Flow } from "../contract/v0/flow.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, probeWorker, sendMail, setBusiness, type Mail, type Session } from "./kit.ts";

const ORIGIN = "https://example.com";
const tag = process.pid % 1000;
const P = `cyc-a${tag}`;
const Q = `cyc-b${tag}`;
const TAGGER = `cyc-t${tag}`;
let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let secret: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A plugin with the kit's mail and flow kinds, and a flow kind whose items
// each name their trigger event: { event, filter }.
function cyclePlugin(name: string): Record<string, string> {
  const b = bundle({ name, scopes: ["gate.send", "crm.contacts.read", "crm.contacts.write", "crm.timeline.read", "forms.read"], mail: true, flow: true });
  const m = JSON.parse(b["manifest.json"]);
  m.store.kinds.push({
    name: "evflow",
    title: "Event flow",
    plural: "Event flows",
    fields: [
      { name: "trigger", title: "Trigger", type: "json", required: true },
      { name: "flow", title: "Flow", type: "json", required: true },
    ],
    approval: { purpose: "marketing", card: { fields: ["trigger"] }, on: { events: ["email.delivered", "email.clicked", "crm.timeline.appended"], field: "trigger" }, flow: "flow" },
  });
  return { ...b, "manifest.json": JSON.stringify(m) };
}

// A plugin whose handler sends under every active item of its kind
// "ondeliv" (on email.delivered) to the event's contact, twice per event (a
// second try, as a retried handler would), noting "<item name>|<result>".
const H = `cyc-h${tag}`;
function handlerPlugin(): Record<string, string> {
  const worker = probeWorker().replace(
    "export default {\n  actions: {",
    `async function on(e: any, ctx: any) {
  const p = e.payload.value;
  for (const t of (await ctx.env.STORE.list("${H}.ondeliv")).things) {
    const s = await ctx.env.GATE.status(t.id);
    if (s?.state !== "active") continue;
    for (let i = 0; i < 2; i++) {
      const out = await ctx.env.GATE.send({ under: t.id, to: p.contactId, subject: t.name, html: "<p>Hi</p>", text: "Hi" }).then((r: any) => r.status, (err: any) => "refused: " + err.message);
      ctx.sql.exec("INSERT INTO notes (body) VALUES (?)", t.name + "|" + out);
    }
  }
}
export default {
  events: { "email.delivered": on },
  actions: {`,
  );
  const b = bundle({ name: H, scopes: ["gate.send", "events.subscribe", "crm.contacts.read"], mail: true, events: { subscribes: ["email.delivered"] }, worker });
  const m = JSON.parse(b["manifest.json"]);
  m.store.kinds.push({
    name: "ondeliv",
    title: "On delivery",
    plural: "On deliveries",
    fields: [
      { name: "subject", title: "Subject", type: "text", required: true },
      { name: "html", title: "HTML", type: "longtext", required: true },
      { name: "text", title: "Text", type: "longtext", required: true },
      { name: "trigger", title: "Trigger", type: "json", required: true },
    ],
    approval: { purpose: "marketing", card: { fields: ["subject", "text"] }, on: { event: "email.delivered", filter: "trigger" } },
  });
  return { ...b, "manifest.json": JSON.stringify(m) };
}

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: ORIGIN } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  const s = await A.post("/settings/provider-events/generic/secret", {}, owner);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  secret = s.body.secret;
  for (const b of [cyclePlugin(P), cyclePlugin(Q), handlerPlugin(), bundle({ name: TAGGER, scopes: ["crm.contacts.write"] })]) {
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  }
});

after(async () => {
  await k?.stop();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function stubOk(name: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}
async function approve(id: string) {
  const c = (await A.get(`/approvals/${id}`, owner)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function until<T>(what: string, fn: () => Promise<T | null | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
let n = 0;
async function person(): Promise<{ id: string; email: string }> {
  const email = `cycle${tag}-${++n}@example.com`;
  const r = await A.post("/contacts", { email, name: "Example Person" }, owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await k.post("/test/consent/seed", { contactId: r.body.contact.id });
  return { id: r.body.contact.id, email };
}
const outbound = async (plugin: string, to: string) =>
  ((await k.get(`/test/fake-core/log?plugin=${plugin}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to).map((e) => e.args[0]);
const subjects = async (plugin: string, to: string) => (await outbound(plugin, to)).map((m) => m.message.subject as string);
const runs = async (item: string) => (await k.get(`/test/flow-runs?item=${item}`)).body.runs as { state: string; contact_id: string }[];
const cycleLines = async (plugin: string, item: string, contactId: string) =>
  ((await A.get(`/plugins/${plugin}/log`, owner)).body.log as { kind: string; message: string; data: any }[]).filter((l) => l.kind === "flow.cycle" && l.data?.item === item && l.data?.contactId === contactId);
async function template(plugin: string, subject: string): Promise<string> {
  return (await stubOk(plugin, "STORE", "save", [`${plugin}.template`, { name: subject, data: { subject, html: `<p>${subject}</p>`, text: subject } }])).id;
}
// One send step, then optionally a tag step, then the end.
function oneEmail(templateId: string, tagAction?: { add?: string[]; remove?: string[] }): Flow {
  return {
    steps: [
      { id: "hello", send: { template: templateId }, next: tagAction ? "tag" : "done" },
      ...(tagAction ? [{ id: "tag", tag: tagAction, next: "done" }] : []),
      { id: "done", end: true },
    ],
  } as Flow;
}
async function approvedFlow(plugin: string, kind: "evflow" | "tagflow", name: string, trigger: unknown, flow: Flow): Promise<{ item: string; approvalId: string }> {
  const item = (await stubOk(plugin, "STORE", "save", [`${plugin}.${kind}`, { name, data: { trigger, flow } }])).id;
  const { approvalId } = await stubOk(plugin, "GATE", "ask", [{ item }]);
  await approve(approvalId);
  return { item, approvalId };
}
// A one-time marketing email from `plugin` to one person, approved and sent.
async function mailTo(plugin: string, contactId: string, subject: string, html = `<p>${subject}</p>`): Promise<{ item: string; approvalId: string }> {
  const call = (binding: string, method: string, args: unknown[]) => stubOk(plugin, binding, method, args);
  const mail: Mail = { to: [contactId], purpose: "marketing", subject, html, text: subject };
  const t = await askMail(call, plugin, mail);
  await approve(t.approvalId);
  const out = await sendMail(call, t.item, mail);
  assert.equal(out[contactId].status, "sent", JSON.stringify(out));
  return t;
}
// The provider message id of the email sent under an approval to a person.
const providerRef = (approvalId: string, contactId: string) =>
  until(`the provider id of ${approvalId}`, async () => {
    const s = ((await k.get(`/test/sends/${approvalId}`)).body.sends as { contact_id: string; status: string; provider_ref: string | null }[]).find((x) => x.contact_id === contactId && x.status === "sent" && x.provider_ref);
    return s?.provider_ref ?? null;
  });
async function delivered(email: string, messageId: string) {
  const raw = JSON.stringify({ events: [{ type: "delivered", channel: "email", address: email, messageId }] });
  const ts = Math.floor(Date.now() / 1000);
  const r = (await k.post("/test/public-loopback", { path: "/_os/p/generic", method: "POST", headers: { "content-type": "application/json", "x-opensignoff-timestamp": String(ts), "x-opensignoff-signature": await signProviderBody(secret, ts, raw) }, body: raw })).body;
  assert.equal(r.status, 200, Buffer.from(r.body, "base64").toString("utf8"));
  assert.deepEqual(JSON.parse(Buffer.from(r.body, "base64").toString("utf8")), { accepted: 1, ignored: 0 });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("cycle detection (issue #322)", () => {
  test("a flow on its own plugin's email.delivered sends once per person per triggering event, never again from its own email", async () => {
    const c = await person();
    const d = await approvedFlow(P, "evflow", "On delivery", { event: "email.delivered", filter: "*" }, oneEmail(await template(P, "Glad it arrived")));
    // Another item's email of the same plugin is delivered: the flow runs.
    const m1 = await mailTo(P, c.id, "First news");
    await delivered(c.email, await providerRef(m1.approvalId, c.id));
    await until("the flow's email", async () => (await subjects(P, c.email)).includes("Glad it arrived"));
    // The flow's own email is delivered: it would start the flow again for
    // the same person, so it is refused, with one line in the log.
    await delivered(c.email, await providerRef(d.approvalId, c.id));
    const lines = await until("the refused start", async () => {
      const l = await cycleLines(P, d.item, c.id);
      return l.length ? l : null;
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0].message, /^A flow did not start for a contact: the email\.delivered event that would start it was caused by this flow's own earlier run or email for the same person, so starting it again would be a loop\.$/);
    await until("the first run ended", async () => ((await runs(d.item)).every((r) => r.state === "done") ? true : null));
    // A second triggering event (another email delivered) runs it again.
    const m2 = await mailTo(P, c.id, "Second news");
    await delivered(c.email, await providerRef(m2.approvalId, c.id));
    await until("the flow's second email", async () => (await subjects(P, c.email)).filter((s) => s === "Glad it arrived").length >= 2);
    // Its second email's delivery is refused too.
    const second = (await runs(d.item)).length;
    assert.equal(second, 2);
    await until("both runs ended", async () => ((await runs(d.item)).every((r) => r.state === "done") ? true : null));
    const ids = ((await k.get(`/test/sends/${d.approvalId}`)).body.sends as { id: string; provider_ref: string; created_at: string }[]).sort((a, b) => a.created_at.localeCompare(b.created_at));
    await delivered(c.email, ids[1].provider_ref);
    await until("the second refused start", async () => ((await cycleLines(P, d.item, c.id)).length === 2 ? true : null));
    await sleep(1000);
    assert.deepEqual((await subjects(P, c.email)).filter((s) => s === "Glad it arrived").length, 2, "once per triggering event");
    assert.equal((await runs(d.item)).length, 2);
  });

  test("a handler's item on its own email.delivered: sent once, then its own email's delivery is refused with one log line", async () => {
    const c = await person();
    const item = (await stubOk(H, "STORE", "save", [`${H}.ondeliv`, { name: "Arrived", data: { subject: "Arrived", html: "<p>Hi</p>", text: "Hi", trigger: "*" } }])).id;
    const { approvalId } = await stubOk(H, "GATE", "ask", [{ item }]);
    await approve(approvalId);
    await sleep(1100);
    const m = await mailTo(H, c.id, "News from the handler plugin");
    await delivered(c.email, await providerRef(m.approvalId, c.id));
    const notes = async () => ((await k.post(`/test/plugins/${H}/actions/sql`, { input: { s: "SELECT body FROM notes ORDER BY id" } })).body.result.value as { body: string }[]).map((x) => x.body);
    await until("the first delivery handled", async () => ((await notes()).length >= 2 ? true : null));
    assert.equal((await notes())[0], "Arrived|sent");
    assert.match((await notes())[1], /^Arrived\|refused: this item was already sent for this email\.delivered event/);
    // The item's own email is delivered: both tries are refused as a loop.
    await delivered(c.email, await providerRef(approvalId, c.id));
    const got = await until("the own delivery handled", async () => {
      const n = await notes();
      return n.length >= 4 ? n : null;
    });
    for (const x of got.slice(2)) assert.match(x, /^Arrived\|refused: the event that would send it was caused by this item's own earlier email or run for the same person, so sending it would start a loop$/);
    const lines = ((await A.get(`/plugins/${H}/log`, owner)).body.log as { kind: string; message: string; data: any }[]).filter((l) => l.kind === "send.cycle" && l.data?.item === item);
    assert.equal(lines.length, 1, "one line for the event, however often the handler tried");
    assert.match(lines[0].message, new RegExp(`^An email of item ${item} to a contact was not sent: the event that would send it was caused by this item's own earlier email`));
    assert.deepEqual((await subjects(H, c.email)).filter((x) => x === "Arrived"), ["Arrived"]);
  });

  test("item A's click starts item B", async () => {
    const c = await person();
    const a = await mailTo(P, c.id, "The spring sale", `<p>See <a href="https://shop.example.org/sale">the sale</a></p>`);
    const b = await approvedFlow(P, "evflow", "After a click", { event: "email.clicked", filter: { item: [a.item] } }, oneEmail(await template(P, "Thanks for looking")));
    const html = (await outbound(P, c.email)).find((m) => m.approvalId === a.approvalId)!.html as string;
    const link = /href="https:\/\/example\.com(\/_os\/c\/[^"]+)"/.exec(html)![1];
    const r = (await k.post("/test/public-loopback", { path: link, method: "GET", headers: {} })).body;
    assert.equal(r.status, 302);
    await until("item B's email", async () => (await subjects(P, c.email)).includes("Thanks for looking"));
    assert.equal((await runs(b.item)).length, 1);
    assert.deepEqual(await cycleLines(P, b.item, c.id), []);
  });

  test("two plugins' flows that tag each other back stop after one round", async () => {
    const c = await person();
    const x = await approvedFlow(P, "tagflow", "Ping", "ping", oneEmail(await template(P, "Ping"), { add: ["pong"], remove: ["ping"] }));
    const y = await approvedFlow(Q, "tagflow", "Pong", "pong", oneEmail(await template(Q, "Pong"), { add: ["ping"], remove: ["pong"] }));
    // Paused for a second, so the tag comes after both approvals.
    await sleep(1100);
    await stubOk(TAGGER, "CRM", "upsertContact", [{ email: c.email, tags: ["ping"] }]);
    // X ran, tagged pong; Y ran, tagged ping back; X is not started again.
    const lines = await until("the refused second ping", async () => {
      const l = await cycleLines(P, x.item, c.id);
      return l.length ? l : null;
    });
    assert.match(lines[0].message, /the crm\.contact\.tagged event that would start it was caused by this flow's own earlier run or email/);
    await sleep(1000);
    assert.deepEqual(await subjects(P, c.email), ["Ping"]);
    assert.deepEqual(await subjects(Q, c.email), ["Pong"]);
    assert.equal((await runs(x.item)).length, 1);
    assert.equal((await runs(y.item)).length, 1);
    assert.deepEqual(await cycleLines(Q, y.item, c.id), []);
    // The round's tags stay as the last step left them.
    const got = (await A.get(`/contacts/${c.id}`, owner)).body.contact;
    assert.deepEqual([...got.tags].sort(), ["ping"]);
  });

  // Last: its trigger matches every email any test sends from now on.
  test("a flow on message.sent timeline entries runs for another plugin's email, never for its own", async () => {
    const c = await person();
    const l = await approvedFlow(Q, "evflow", "On any email", { event: "crm.timeline.appended", filter: { kind: "message.sent" } }, oneEmail(await template(Q, "We saw you got mail")));
    await sleep(1100);
    await mailTo(P, c.id, "Hello from the other plugin");
    await until("the flow's email", async () => (await subjects(Q, c.email)).includes("We saw you got mail"));
    await until("its own email's entry refused", async () => ((await cycleLines(Q, l.item, c.id)).length === 1 ? true : null));
    await sleep(1000);
    assert.deepEqual(await subjects(Q, c.email), ["We saw you got mail"]);
    assert.equal((await runs(l.item)).length, 1);
  });
});
