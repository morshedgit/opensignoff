// The catalog plugin templates (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

let t: CatalogTestKernel;
let welcome = "";

before(async () => {
  t = await catalogTestKernel("templates");
  await t.installFromCatalog();
  const r = await t.A.post("/store/templates.template", {
    name: "Welcome",
    data: {
      subject: "Hi {{first_name|there}}",
      html: `<html><body style="background:#ffffff"><h1 style="color:#111111">Hello {{first_name}} {{nickname|<friend>}}</h1><p>Sent to {{email}}</p></body></html>`,
      text: "Hello {{first_name}}, see you soon.",
      notes: "For new sign-ups.",
    },
  }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  welcome = r.body.thing.id;
});

after(async () => {
  await t?.stop();
});

describe("templates: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "templates");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-templates", "template-preview", "template-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "templates");
    assert.equal(e.state, "catalog");
    assert.equal(e.offer, null);
  });

  // Issue #455: the count of templates shows above the kind's list.
  test("its count of templates is the kind's stat, under its menu entry", async () => {
    const k = (await t.A.get("/kinds", t.owner)).body.kinds.find((x: { name: string }) => x.name === "templates.template");
    assert.deepEqual(k.stats, ["stat-templates"]);
    assert.equal(typeof (await t.act<{ total: number }>("templateStats", {})).total, "number");
  });
});

describe("templates: its actions", () => {
  test("templatePreview fills merge fields for the sample reader and escapes them", async () => {
    const p = await t.act<{ html: string }>("templatePreview", { id: welcome });
    assert.match(p.html, /Subject:<\/span> Hi Ann/);
    assert.match(p.html, /Hello Ann &lt;friend&gt;/);
    assert.match(p.html, /Sent to ann@example\.com/);
    assert.doesNotMatch(p.html, /\{\{/);
    assert.match(p.html, /<pre id="osx-plain" class="osx-plain">Hello Ann, see you soon\.<\/pre>/);
  });

  test("duplicateTemplate makes a copy with the same content; Staff may not", async () => {
    const r = await t.act<{ id: string; message: string }>("duplicateTemplate", { id: welcome }, t.owner);
    assert.equal(r.message, `Made "Welcome (copy)". Open it to edit.`);
    assert.notEqual(r.id, welcome);
    const a = await t.act("getTemplate", { templateId: welcome });
    const b = await t.act("getTemplate", { templateId: r.id });
    assert.equal(b.name, "Welcome (copy)");
    assert.deepEqual({ ...b, name: a.name }, a);
    const refused = await t.tryAct("duplicateTemplate", { id: welcome });
    assert.equal(refused.status, 403);
    const s = await t.act("templateStats", {});
    assert.equal(s.total, 2);
  });

  test("templateCards draws a card only for ids that exist", async () => {
    const r = await t.act<{ cards: Record<string, { html: string }> }>("templateCards", { ids: [welcome, "no-such-id"] });
    assert.deepEqual(Object.keys(r.cards), [welcome]);
    assert.match(r.cards[welcome].html, /<p class="h">Hello/);
    assert.match(r.cards[welcome].html, /<dd>Hi \{\{first_name\|there\}\}<\/dd>/);
  });

  test("an unknown id is refused, and so is input the schema does not allow", async () => {
    const dup = await t.tryAct("duplicateTemplate", { id: "no-such-id" }, t.owner);
    assert.notEqual(dup.status, 200);
    assert.match(JSON.stringify(dup.body), /No template has that id/);
    const get = await t.tryAct("getTemplate", { templateId: "no-such-id" });
    assert.notEqual(get.status, 200);
    const bad = await t.tryAct("templateCards", { ids: [] });
    assert.equal(bad.status, 400);
    const missing = await t.act<{ html: string }>("templatePreview", { id: "no-such-id" });
    assert.match(missing.html, /Template not found/);
  });
});
