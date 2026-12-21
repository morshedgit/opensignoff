// The catalog plugin forms (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

let t: CatalogTestKernel;
const ids: Record<string, string> = {};
const KIND = "forms.form";

const GOOD = `<form><label for="e">Email</label><input id="e" type="email" name="email" required><button type="submit">Join</button></form>`;
const NO_EMAIL = `<form><label for="n">Name</label><input id="n" type="text" name="name" required><button type="submit">Join</button></form>`;

async function saveForm(name: string, slug: string, html: string): Promise<string> {
  const r = await t.A.post(`/store/${KIND}`, { name, data: { slug, html, status: "Draft" } }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.thing.id;
}

const livePaths = async () => ((await t.A.get("/pages", t.owner)).body.pages as { path: string }[]).map((p) => p.path);

before(async () => {
  t = await catalogTestKernel("forms", { vars: { PUBLIC_ORIGIN: "https://example.com" } });
  await t.installFromCatalog();
  ids.good = await saveForm("Newsletter", "newsletter", GOOD);
  ids.bad = await saveForm("No email", "no-email", NO_EMAIL);
});

after(async () => {
  await t?.stop();
});

describe("forms: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "forms");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-signups", "stat-live", "stat-total", "form-preview", "form-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "forms");
    assert.equal(e.state, "catalog");
  });
});

describe("forms: its actions", () => {
  test("publishForm refuses a form without a required email field", async () => {
    // A plugin's own refusal comes back as a failed action, and no ticket is made.
    const r = await t.tryAct("publishForm", { id: ids.bad }, t.owner);
    assert.equal(r.body.error?.code, "action.failed", JSON.stringify(r.body));
    assert.match(r.body.error.message, /must ask for an email address/);
    assert.equal((await t.approvals()).filter((a) => a.state === "pending").length, 0);
    const schema = await t.tryAct("publishForm", { id: ids.bad, extra: 1 }, t.owner);
    assert.equal(schema.status, 400);
  });

  test("formPreview shows the form's full address on the public host, and the embed snippet frames it from there (issue #374)", async () => {
    const p = await t.act("formPreview", { id: ids.good });
    assert.match(p.html, /https:\/\/example\.com\/forms\/newsletter/);
    // The snippet (HTML-escaped in the panel): the frame's full address,
    // and messages to and from the public host's origin only.
    assert.match(p.html, /&lt;iframe src=&quot;https:\/\/example\.com\/forms\/newsletter&quot;/);
    assert.match(p.html, /var O=&quot;https:\/\/example\.com&quot;\|\|location\.origin/);
    assert.doesNotMatch(p.html, /postMessage\(\{osFormTheme:t\(\)\},location\.origin\)/);
  });

  test("publishForm makes a page ticket; nothing is live until an Owner approves", async () => {
    const refused = await t.tryAct("publishForm", { id: ids.good });
    assert.equal(refused.status, 403);
    const r = await t.act("publishForm", { id: ids.good }, t.owner);
    assert.match(r.message, /Asked to put \/forms\/newsletter live/);
    assert.ok(!(await livePaths()).includes("/forms/newsletter"));
    const d = await t.decide(r.approvalId, "approve");
    assert.equal(d.status, 200, JSON.stringify(d.body));
    await t.until("the form to go live", async () => (await livePaths()).includes("/forms/newsletter"));
    const s = await t.act("formStats", {});
    assert.equal(s.liveForms, 1);
  });

  test("unpublishForm takes it off the site at once", async () => {
    const r = await t.act("unpublishForm", { id: ids.good }, t.owner);
    assert.match(r.message, /Took \/forms\/newsletter off the site/);
    assert.ok(!(await livePaths()).includes("/forms/newsletter"));
    assert.equal((await t.act("formStats", {})).liveForms, 0);
  });
});
