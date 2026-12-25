// The catalog plugin campaigns (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Its catalog neighbours
// templates and segments are installed too, for the kinds a campaign links
// to. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

let t: CatalogTestKernel;
const ids: Record<string, string> = {};

// A thing saved as an Owner saves one in the app (POST /api/store/:kind).
async function save(kind: string, name: string, data: Record<string, unknown>): Promise<string> {
  const r = await t.A.post(`/store/${kind}`, { name, data }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.thing?.id ?? r.body.id;
  assert.equal(typeof id, "string", JSON.stringify(r.body));
  return id;
}

// An action that throws is refused as the kernel's action.failed, with the plugin's words.
function refused(r: { status: number; body: any }, words: RegExp) {
  assert.equal(r.status, 500, JSON.stringify(r.body));
  assert.equal(r.body.error.code, "action.failed");
  assert.match(r.body.error.message, words);
}

before(async () => {
  t = await catalogTestKernel("campaigns");
  for (const neighbour of ["templates", "segments"]) {
    const r = await t.A.post(`/catalog/${neighbour}/request`, {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const d = await t.decide(r.body.ticket.approvalId, "approve");
    assert.equal(d.status, 200, JSON.stringify(d.body));
  }
  await t.installFromCatalog();
  for (const [key, email] of [["ann", "ann@example.com"], ["bob", "bob@example.com"]] as const) {
    ids[key] = await t.saveContact({ name: key, email, tags: ["newsletter"], consent: true });
  }
  ids.template = await save("templates.template", "Spring note", {
    subject: "Hello {{first_name|there}}",
    html: "<html><body><h1>Spring is here</h1><p>Hi {{first_name|there}}.</p></body></html>",
    text: "Hi {{first_name|there}}. Spring is here.",
  });
  ids.segment = await save("segments.segment", "Newsletter", { tags: "newsletter" });
});

after(async () => {
  await t?.stop();
});

describe("campaigns: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "campaigns");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-sent", "stat-clicked", "stat-waiting", "stat-drafts", "campaign-samples", "campaign-preview", "campaign-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "campaigns");
    assert.equal(e.state, "catalog");
  });
});

describe("campaigns: its actions", () => {
  test("prepareCampaign without a template is refused", async () => {
    const id = await save("campaigns.campaign", "No template", { segment: ids.segment, status: "draft" });
    const r = await t.tryAct("prepareCampaign", { id }, t.owner);
    refused(r, /Pick a template first, then Prepare\./);
  });

  test("prepareCampaign refuses a template with a list section (issue #436)", async () => {
    const posts = await save("templates.template", "Posts note", {
      subject: "News",
      html: "<p>Hi</p>{{#list.latest-posts.posts}}<p><a href=\"{{item.url}}\">{{item.title}}</a></p>{{/list.latest-posts.posts}}",
      text: "Hi",
    });
    const id = await save("campaigns.campaign", "With posts", { template: posts, segment: ids.segment, status: "draft" });
    refused(await t.tryAct("prepareCampaign", { id }, t.owner), /a list another plugin fills in .*only automations do/);
  });

  test("prepareCampaign refuses what the one checker refuses (issue #463)", async () => {
    const cases: [string, Record<string, string>, RegExp][] = [
      ["a phone", { subject: "Hi", html: "<p>Call {{phone}}</p>", text: "Call {{phone}}" }, /cannot be sent as it is: .*\{\{phone\}\}/],
      ["a deeper field", { subject: "Hi", html: "<p>{{field.x.y}}</p>", text: "{{field.x.y}}" }, /cannot be sent as it is: .*\{\{field\.x\.y\}\}/],
      ["a misplaced footer placeholder", { subject: "Hi", html: '<p style="{{unsubscribe_url}}">Hi</p>', text: "Hi" }, /cannot be sent as it is: .*unsubscribe/],
      ["a long fallback", { subject: "Hi", html: "<p>Hi {{first_name|" + "x".repeat(41) + "}}</p>", text: "Hi" }, /cannot be sent as it is/],
    ];
    for (const [name, tpl, words] of cases) {
      const tid = await save("templates.template", `Bad: ${name}`, tpl);
      const id = await save("campaigns.campaign", `Bad: ${name}`, { template: tid, segment: ids.segment, status: "draft" });
      refused(await t.tryAct("prepareCampaign", { id }, t.owner), words);
    }
  });

  test("prepareCampaign copies the template and fixes the segment's members", async () => {
    ids.campaign = await save("campaigns.campaign", "Spring", { template: ids.template, segment: ids.segment, status: "draft" });
    const r = await t.act("prepareCampaign", { id: ids.campaign }, t.owner);
    assert.match(r.message, /Ready for 2 people from "Newsletter", using "Spring note"\./);
    const people = await t.act("campaignRecipients", { id: ids.campaign });
    assert.deepEqual(people.rows.map((x: { email: string }) => x.email).sort(), ["ann@example.com", "bob@example.com"]);
    assert.deepEqual([...new Set(people.rows.map((x: { result: string }) => x.result))], ["Not asked yet"]);
  });

  test("sendCampaign before approval is refused, and Staff may not send", async () => {
    const r = await t.tryAct("sendCampaign", { id: ids.campaign }, t.owner);
    refused(r, /not approved yet: Ask for approval first\./);
    const staff = await t.tryAct("sendCampaign", { id: ids.campaign });
    assert.equal(staff.status, 403);
  });

  test("askCampaign makes a ticket and nothing is sent until a yes", async () => {
    // The approval shows the email alone; the campaign's own screen has the
    // state and the Email and Plain text tabs, which need the design kit.
    const preview = await t.act("campaignPreview", { id: ids.campaign }, t.owner);
    assert.match(preview.html, /<style>[^<]*\.above\{/);
    assert.match(preview.html, /As [^<]+ gets it/);
    assert.doesNotMatch(preview.html, /kit-|#plain|<pre/);
    assert.match((await t.act("campaignSamples", { id: ids.campaign }, t.owner)).html, /kit-tabs/);
    const r = await t.act("askCampaign", { id: ids.campaign }, t.owner);
    assert.match(r.message, /Asked for approval to email 2 people\./);
    assert.equal(typeof r.approvalId, "string");
    const ticket = (await t.approvals()).find((a) => a.approvalId === r.approvalId);
    assert.equal(ticket?.state, "pending");
    const waiting = await t.tryAct("sendCampaign", { id: ids.campaign }, t.owner);
    refused(waiting, /waiting for approval, so it cannot send/);
    const stats = await t.act("campaignStats", {});
    assert.equal(stats.waiting, 1);
    assert.deepEqual(await t.sent(), []);
  });

  test("duplicateCampaign makes a draft with the same template and segment", async () => {
    const r = await t.act("duplicateCampaign", { id: ids.campaign }, t.owner);
    assert.match(r.message, /Made "Spring \(copy\)" as a draft\./);
    const copy = await t.A.get(`/store/campaigns.campaign/${r.id}`, t.owner);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const data = (copy.body.thing ?? copy.body).data;
    assert.equal(data.template, ids.template);
    assert.equal(data.segment, ids.segment);
    assert.equal(data.status, "draft");
  });
});
