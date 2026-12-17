// The catalog plugin automations (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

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
    assert.deepEqual(p.ui.map((x) => x.id), ["overview"]);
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

// A website hook from the catalog plugin site-hooks starts a flow each time
// it is sent (issue #344), only for people who typed their email.
describe("automations: a website hook as the trigger", () => {
  let key: string;
  let flowId: string;
  const call = async (body: Record<string, unknown>) => {
    const r = (await t.k.post("/test/public-loopback", { path: "/_os/h/site-hooks/guide-download", method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) })).body;
    const text = Buffer.from(r.body, "base64").toString("utf8");
    assert.equal(r.status, 200, text);
    return JSON.parse(text);
  };
  const mails = async (to: string) =>
    ((await t.k.get("/test/fake-core/log?plugin=automations")).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND" && e.args[0].to === to);
  const runs = async () => (await t.k.get(`/test/flow-runs?item=${flowId}`)).body.runs as { contact_id: string; state: string }[];

  before(async () => {
    const r = await t.A.post("/catalog/site-hooks/request", {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal((await t.decide(r.body.ticket.approvalId, "approve")).status, 200);
    const k = await t.A.post("/plugins/site-hooks/inbound/keys", { label: "Website" }, t.owner);
    assert.equal(k.status, 201, JSON.stringify(k.body));
    key = k.body.secret;
    await save("site-hooks.hook", "Guide download", { status: "Live", slug: "guide-download", access: "With a key, from your site's server", consentText: "Send me the newsletter.", trigger: "Guide download" });
    flowId = await save(FLOW, "Guide follow-up", {
      trigger: { event: "site-hooks.received", filter: "Guide download" },
      flow: { steps: [{ id: "hello", send: { template: ids.template }, next: "done" }, { id: "done", end: true }] },
    });
  });

  test("the flowchart says it in plain words, and asking for approval keeps it to people who typed their email", async () => {
    const g = await t.act("flowGraph", { id: flowId });
    assert.equal(g.trigger.title, `When a website hook "Guide download" is received`);
    const r = await t.act("askFlow", { id: flowId }, t.owner);
    const thing = await t.A.get(`/store/${FLOW}/${flowId}`, t.owner);
    const trig = thing.body.thing.data.trigger;
    assert.deepEqual(trig.kind === "untrusted_data" ? trig.value : trig, { event: "site-hooks.received", filter: { trigger: ["Guide download"], emailTyped: true } });
    const card = (await t.approvals()).find((a) => a.approvalId === r.approvalId);
    assert.match(JSON.stringify(card), /emailTyped/);
    const d = await t.decide(r.approvalId, "approve");
    assert.equal(d.status, 200, JSON.stringify(d.body));
  });

  test("each submission sends the flow's email once to the hook's contact; a phone-only submission sends nothing", async () => {
    const phoneOnly = await t.saveContact({ name: "Phone Person", email: "phone.person@example.com", phone: "+12025550191", consent: true });
    const p = await call({ phone: "+12025550191", consent: "on" });
    assert.equal(p.contactId, phoneOnly);
    const first = await call({ email: "hook.reader@example.com", consent: "on" });
    assert.equal(first.consent, "recorded");
    await t.until("the first email", async () => (await mails("hook.reader@example.com")).length === 1);
    await t.until("the run to end", async () => (await runs()).every((x) => x.state !== "running"));
    // The same person again: the flow starts again (no reentry rule), one more email.
    await call({ email: "hook.reader@example.com" });
    await t.until("the second email", async () => (await mails("hook.reader@example.com")).length === 2);
    assert.equal((await runs()).filter((x) => x.contact_id === first.contactId).length, 2);
    // The phone-only submission matched a contact whose email nobody typed: no run, no email.
    assert.equal((await runs()).filter((x) => x.contact_id === phoneOnly).length, 0);
    assert.equal((await mails("phone.person@example.com")).length, 0);
  });

  test("a filter on the hook's name keeps it when asked, and starts only for that hook", async () => {
    await save("site-hooks.hook", "Price list", { status: "Live", slug: "price-list", access: "With a key, from your site's server", consentText: "Send me the newsletter." });
    const only = await save(FLOW, "Price list follow-up", {
      trigger: { event: "site-hooks.received", filter: { hook: "Price list" } },
      flow: { steps: [{ id: "hello", send: { template: ids.template }, next: "done" }, { id: "done", end: true }] },
    });
    const g = await t.act("flowGraph", { id: only });
    assert.equal(g.trigger.title, `When a website hook named "Price list" is received`);
    const r = await t.act("askFlow", { id: only }, t.owner);
    const trig = (await t.A.get(`/store/${FLOW}/${only}`, t.owner)).body.thing.data.trigger;
    assert.deepEqual(trig.kind === "untrusted_data" ? trig.value : trig, { event: "site-hooks.received", filter: { hook: "Price list", emailTyped: true } });
    assert.equal((await t.decide(r.approvalId, "approve")).status, 200);
    const onlyRuns = async () => (await t.k.get(`/test/flow-runs?item=${only}`)).body.runs as { contact_id: string }[];
    // The guide hook: the guide automation runs, this one does not.
    const guide = await call({ email: "guide.only@example.com", consent: "on" });
    await t.until("the guide email", async () => (await mails("guide.only@example.com")).length === 1);
    const price = (await t.k.post("/test/public-loopback", { path: "/_os/h/site-hooks/price-list", method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ email: "price.only@example.com", consent: "on" }) })).body;
    assert.equal(price.status, 200);
    await t.until("the price list email", async () => (await mails("price.only@example.com")).length === 1);
    const ran = (await onlyRuns()).map((x) => x.contact_id);
    assert.equal(ran.length, 1);
    assert.ok(!ran.includes(guide.contactId));
  });
});
