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
  t = await catalogTestKernel("automations");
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
