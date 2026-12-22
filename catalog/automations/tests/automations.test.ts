// The catalog plugin automations (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { bundle } from "../../../scripts/kit.ts";

let t: CatalogTestKernel;
const ids: Record<string, string> = {};
const FLOW = "automations.flow";

// A thing saved through the store API as the Owner; resolves with its id.
async function save(kind: string, name: string, data: Record<string, unknown>): Promise<string> {
  const r = await t.A.post(`/store/${kind}`, { name, data }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.thing.id;
}

before(async () => {
  t = await catalogTestKernel("automations", { vars: { PUBLIC_ORIGIN: "https://example.com" } });
  await t.installFromCatalog();
  // The catalog templates plugin, for the emails a flow sends.
  const r = await t.A.post("/catalog/templates/request", {}, t.owner);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const d = await t.decide(r.body.ticket.approvalId, "approve");
  assert.equal(d.status, 200, JSON.stringify(d.body));
  ids.template = await save("templates.template", "Welcome", { subject: "Welcome aboard", html: "<p>Hello {{first_name|there}}</p>", text: "Hello {{first_name|there}}" });
  await t.saveContact({ name: "Dee", email: "dee@example.com", tags: ["vip"], consent: true });
});

after(async () => {
  await t?.stop();
});

describe("automations: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "automations");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-on", "stat-sent", "stat-clicked", "flow-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "automations");
    assert.equal(e.state, "catalog");
  });
});

describe("automations: its actions", () => {
  test("askFlow refuses an automation with no steps", async () => {
    const id = await save(FLOW, "Empty", { trigger: { event: "crm.contact.tagged", filter: "vip" }, flow: { steps: [] } });
    // The plugin throws, so the kernel answers action.failed; no ticket is made.
    const r = await t.tryAct("askFlow", { id }, t.owner);
    assert.equal(r.body.error.code, "action.failed", JSON.stringify(r.body));
    assert.match(r.body.error.message, /Add at least one step/);
    assert.equal((await t.approvals()).filter((a) => a.state === "pending").length, 0);
  });

  test("flowGraph describes the trigger and each step in plain words", async () => {
    ids.flow = await save(FLOW, "VIP welcome", {
      trigger: { event: "crm.contact.tagged", filter: "vip" },
      flow: {
        steps: [
          { id: "hello", send: { template: ids.template }, next: "pause" },
          { id: "pause", wait: "2 days", next: "check" },
          { id: "check", if: { event: "email.clicked", since: "hello" }, then: "done", else: "done" },
          { id: "done", end: true },
        ],
      },
    });
    const g = await t.act("flowGraph", { id: ids.flow });
    assert.equal(g.name, "VIP welcome");
    assert.equal(g.stateLabel, "Off: not asked yet");
    assert.equal(g.trigger.title, 'When tagged "vip"');
    assert.deepEqual(g.steps.map((s: { type: string }) => s.type), ["send", "wait", "if", "end"]);
    assert.equal(g.steps[0].title, "Welcome");
    assert.deepEqual(g.steps[0].target, { kind: "templates.template", id: ids.template, hint: "Template" });
    assert.equal(g.steps[1].title, "2 days");
    assert.equal(g.steps[2].title, 'Clicked link in "Welcome"');
  });

  test("Staff may not ask to turn an automation on", async () => {
    const r = await t.tryAct("askFlow", { id: ids.flow });
    assert.equal(r.status, 403, JSON.stringify(r.body));
  });

  test("askFlow on a valid flow makes a ticket and sends nothing", async () => {
    const r = await t.act("askFlow", { id: ids.flow }, t.owner);
    assert.match(r.message, /waits in Approvals/);
    const ticket = (await t.approvals()).find((a) => a.approvalId === r.approvalId);
    assert.equal(ticket?.state, "pending");
    const g = await t.act("flowGraph", { id: ids.flow });
    assert.equal(g.stateLabel, "Waiting for approval");
    const thing = await t.A.get(`/store/${FLOW}/${ids.flow}`, t.owner);
    assert.equal(thing.body.thing.data.status, "asked");
    assert.deepEqual(await t.sent(), []);
    const stats = await t.act("automationStats", {});
    assert.deepEqual(stats, { on: 0, sent: 0, clicks: 0 });
  });
});

// Issue #344: automations offers every event of the trigger catalogue
// (approval.on.events "*"), from any plugin, with the kernel's words for it.
const ONE_EMAIL = { steps: [{ id: "hello", send: { template: "" }, next: "done" }, { id: "done", end: true }] };
const oneEmail = () => ({ steps: ONE_EMAIL.steps.map((x) => (x.send ? { ...x, send: { template: ids.template } } : x)) });
const mails = async (to: string) =>
  ((await t.k.get("/test/fake-core/log?plugin=automations")).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to);
const runsOf = async (item: string) => (await t.k.get(`/test/flow-runs?item=${item}`)).body.runs as { contact_id: string; state: string }[];
async function turnOn(id: string): Promise<void> {
  const r = await t.act("askFlow", { id }, t.owner);
  const d = await t.decide(r.approvalId, "approve");
  assert.equal(d.status, 200, JSON.stringify(d.body));
}

// A plugin automations has never heard of: it reports a visit about a contact.
const VISITS = "visit-log";
const VISITS_WORKER = `
export default {
  actions: {
    async visit(input: any, ctx: any) {
      return await ctx.env.EVENTS.emit("visit-log.checked_in", input.o);
    },
  },
};
`;

describe("automations: any plugin's event of the trigger catalogue", () => {
  let flowId: string;
  before(async () => {
    await t.install(
      bundle({
        name: VISITS,
        scopes: ["events.emit"],
        events: { emits: [{ type: "visit-log.checked_in", description: "A person checked in.", contact: "contactId", readScopes: ["crm.contacts.read"], payloadSchema: { type: "object", properties: { contactId: { type: "string" }, room: { type: "string" }, emailTyped: { type: "boolean" } }, required: ["contactId", "room"] } }] },
        actions: ["visit"],
        worker: VISITS_WORKER,
      }),
    );
    flowId = await save(FLOW, "After a visit", { trigger: { event: "visit-log.checked_in", filter: { room: "Studio" } }, flow: oneEmail() });
  });

  test("its card and flowchart show the trigger in the kernel's words, read through GATE.triggers on a read-only card", async () => {
    const r = await t.A.post(`/kinds/${FLOW}/cards`, { ids: [flowId] }, t.owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.refused, {});
    assert.match(JSON.stringify(r.body.cards[flowId]), /When plugin visit-log reports visit-log\.checked_in about a contact/);
    const g = await t.act("flowGraph", { id: flowId });
    assert.equal(g.trigger.title, "When plugin visit-log reports visit-log.checked_in about a contact");
    assert.match(JSON.stringify(g.trigger), /room is \\"Studio\\"/);
  });

  test("approved, it starts on that event for the room it names, and sends the flow's email", async () => {
    await turnOn(flowId);
    const id = await t.saveContact({ name: "Vi Visitor", email: "vi.visitor@example.com", consent: true });
    const other = await t.saveContact({ name: "Ola Other", email: "ola.other@example.com", consent: true });
    await t.A.post(`/plugins/${VISITS}/actions/visit`, { input: { o: { contactId: other, room: "Lobby" } } }, t.owner);
    const v = await t.A.post(`/plugins/${VISITS}/actions/visit`, { input: { o: { contactId: id, room: "Studio" } } }, t.owner);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    await t.until("the visit email", async () => (await mails("vi.visitor@example.com")).length === 1);
    assert.deepEqual((await runsOf(flowId)).map((x) => x.contact_id), [id]);
    assert.equal((await mails("ola.other@example.com")).length, 0);
  });

  test("an event that says emailTyped: false starts the flow, and its email step is skipped", async () => {
    const id = await t.saveContact({ name: "Pat Phone", email: "pat.phone@example.com", consent: true });
    const v = await t.A.post(`/plugins/${VISITS}/actions/visit`, { input: { o: { contactId: id, room: "Studio", emailTyped: false } } }, t.owner);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    await t.until("the run to end", async () => (await runsOf(flowId)).some((x) => x.contact_id === id && x.state !== "running"));
    const skipped = (await t.log()).filter((l) => l.kind === "flow.step" && /emailTyped is false/.test(JSON.stringify(l)));
    assert.ok(skipped.length >= 1, "the plugin log says why the email was not sent");
    assert.equal((await mails("pat.phone@example.com")).length, 0);
  });
});

// The catalog plugin site-hooks: its event starts an automation filtered by
// the hook's trigger name or by its name; a call with a phone number only
// starts the flow and sends no email.
describe("automations: a website hook's event", () => {
  let key: string;
  let byTrigger: string;
  let byHook: string;
  const call = async (slug: string, body: Record<string, unknown>) => {
    const r = (await t.k.post("/test/public-loopback", { path: `/_os/h/site-hooks/${slug}`, method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) })).body;
    const text = Buffer.from(r.body, "base64").toString("utf8");
    assert.equal(r.status, 200, text);
    return JSON.parse(text);
  };

  before(async () => {
    const r = await t.A.post("/catalog/site-hooks/request", {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal((await t.decide(r.body.ticket.approvalId, "approve")).status, 200);
    const k = await t.A.post("/plugins/site-hooks/inbound/keys", { label: "Website" }, t.owner);
    assert.equal(k.status, 201, JSON.stringify(k.body));
    key = k.body.secret;
    await save("site-hooks.hook", "Guide download", { status: "Live", slug: "guide-download", access: "With a key, from your site's server", consentText: "Send me the newsletter.", trigger: "Guide request" });
    await save("site-hooks.hook", "Price list", { status: "Live", slug: "price-list", access: "With a key, from your site's server", consentText: "Send me the newsletter." });
    byTrigger = await save(FLOW, "Guide follow-up", { trigger: { event: "site-hooks.received", filter: { trigger: "Guide request" } }, flow: oneEmail() });
    byHook = await save(FLOW, "Price list follow-up", { trigger: { event: "site-hooks.received", filter: { hook: "Price list" } }, flow: oneEmail() });
    await turnOn(byTrigger);
    await turnOn(byHook);
  });

  test("filtered by trigger name or by hook name, each starts only for its own hook", async () => {
    const guide = await call("guide-download", { email: "guide.reader@example.com", consent: "on" });
    const price = await call("price-list", { email: "price.reader@example.com", consent: "on" });
    await t.until("the guide email", async () => (await mails("guide.reader@example.com")).length === 1);
    await t.until("the price list email", async () => (await mails("price.reader@example.com")).length === 1);
    assert.deepEqual((await runsOf(byTrigger)).map((x) => x.contact_id), [guide.contactId]);
    assert.deepEqual((await runsOf(byHook)).map((x) => x.contact_id), [price.contactId]);
  });

  // Issue #367: Tell the team. An Owner approves who is told and the email;
  // the kernel sends it on each matching hook call, to the team only.
  test("Tell the team: approved, a hook call emails the team and not the person who called", async () => {
    const id = await save("automations.notice", "Guide lead to sales", {
      trigger: { event: "site-hooks.received", filter: { hook: "Guide download" } },
      team: { addresses: ["sales@example.com"], roles: ["owner"] },
      subject: "Guide request from {{contact.email|someone}}",
      text: "Hook: {{event.hook}}\nContact: {{contact.email}}",
    });
    const r = await t.act("askNotice", { id }, t.owner);
    assert.match(r.message, /waits in Approvals/);
    const ticket = (await t.approvals()).find((a) => a.approvalId === r.approvalId);
    assert.equal(ticket?.scope, "gate.internal");
    assert.equal((await t.decide(r.approvalId, "approve")).status, 200);
    await call("guide-download", { email: "team.reader@example.com", consent: "on" });
    await t.until("the team's email", async () => (await mails("sales@example.com")).length === 1);
    const m = (await mails("sales@example.com"))[0].args[0];
    assert.equal(m.purpose, "internal");
    assert.equal(m.message.subject, "Guide request from team.reader@example.com");
    assert.match(m.text, /^Hook: Guide download\nContact: team\.reader@example\.com/);
    assert.match(m.text, /\n\nParts of this message were typed by a website visitor\.\n\n-- \n/);
    await t.until("the owner's email", async () => (await mails("owner@example.test")).length === 1);
    // The guide flow emails the caller once; the notice never does.
    await t.until("the guide email", async () => (await mails("team.reader@example.com")).length === 1);
    assert.ok((await mails("team.reader@example.com")).every((e) => e.args[0].purpose !== "internal"));
  });

  test("a call with a phone number only starts the flow and sends no email", async () => {
    const id = await t.saveContact({ name: "Phone Person", email: "phone.person@example.com", phone: "+12025550191", consent: true });
    const p = await call("guide-download", { phone: "+12025550191" });
    assert.equal(p.contactId, id);
    await t.until("the run to end", async () => (await runsOf(byTrigger)).some((x) => x.contact_id === id && x.state !== "running"));
    assert.equal((await mails("phone.person@example.com")).length, 0);
    assert.ok((await t.log()).some((l) => l.kind === "flow.step" && /site-hooks\.received event says/.test(JSON.stringify(l))));
  });

  // Issue #462: a hook with a file passes the visitor's download link and
  // the file's name on with its event, as values it makes itself, so the
  // automation's email carries a working link and the title in its subject.
  test("a download hook's event gives the automation's email a working link and the file's title, in the subject too", async () => {
    const PDF = Buffer.from("%PDF-1.4\n%price guide\n");
    const up = await t.A.upload(t.owner, PDF, "price-guide.pdf");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const hook = await save("site-hooks.hook", "Price guide", { status: "Live", slug: "price-guide", access: "With a key, from your site's server", consentText: "Send me the newsletter.", download: up.body.file.id, downloadTitle: "Price Guide 2027", linkMinutes: 10080 });
    const asked = await t.A.post("/plugins/site-hooks/actions/askDownload", { input: { id: hook } }, t.owner);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const card = (await t.A.get(`/approvals/${asked.body.result.approvalId}`, t.owner)).body.approval;
    assert.equal(card.payload.minutes, 10080, JSON.stringify(card.payload));
    assert.equal((await t.decide(asked.body.result.approvalId, "approve")).status, 200);
    const tpl = await save("templates.template", "Your guide", {
      subject: "Your copy of {{event.details|our guide}}",
      html: '<p>Hello {{first_name|there}}, <a href="{{event.link}}">download {{event.details|the guide}}</a>.</p>',
      text: "Hello {{first_name|there}}, download {{event.details|the guide}}: {{event.link|(no link)}}",
    });
    const flow = await save(FLOW, "Price guide follow-up", { trigger: { event: "site-hooks.received", filter: { hook: "Price guide" } }, flow: { steps: [{ id: "hello", send: { template: tpl }, next: "done" }, { id: "done", end: true }] } });
    await turnOn(flow);

    const to = "guide.taker@example.com";
    const answer = await call("price-guide", { email: to, name: "Gil Example", consent: "on" });
    assert.equal(answer.download.name, "price-guide.pdf");
    const left = Date.parse(answer.download.expiresAt) - Date.now();
    assert.ok(left > 10079 * 60_000 && left <= 10080 * 60_000 + 5000, String(left));
    const [m] = await t.until("the guide email", async () => {
      const x = await mails(to);
      return x.length ? x : null;
    });
    const mail = m.args[0];
    assert.equal(mail.message.subject, "Your copy of Price Guide 2027", "the hook's title for the file, not its name");
    assert.ok(mail.html.includes("download Price Guide 2027</a>"), mail.html);
    // The link is the visitor's own share link, the one the website got (a
    // link to the business's own host is tracked in place), and it gives the
    // approved file.
    const href = /<a href="([^"]+)">download/.exec(mail.html)![1].replace(/&amp;/g, "&");
    const u = new URL(href);
    assert.equal(`${u.origin}${u.pathname}`, answer.download.url, href);
    const file = (await t.k.post("/test/public-loopback", { path: `${u.pathname}${u.search}` })).body;
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(file.body, "base64"), PDF);
    assert.ok(mail.text.includes("download Price Guide 2027:"), mail.text);
  });
});
