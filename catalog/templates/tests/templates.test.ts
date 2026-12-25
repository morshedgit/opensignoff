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
    assert.match(p.html, /<p>Hi Ann/);
    assert.match(p.html, /Hello Ann &lt;friend&gt;/);
    assert.match(p.html, /Sent to ann@example\.com/);
    assert.doesNotMatch(p.html, /\{\{/);
    assert.match(p.html, /<pre id="plain" class="kit-text kit-other">Hello Ann, see you soon\.<\/pre>/);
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
    assert.match(r.cards[welcome].html, /<p class="kit-glance-title">Hello/);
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

// Issue #477: one email footer the user edits, which templates use.
describe("templates: the email footer", () => {
  let footerId = "";
  const getT = (id: string) => t.act<{ html: string; text: string }>("getTemplate", { templateId: id });

  test("Use the footer makes the footer with the kernel's wording the first time and puts it at the end of the template", async () => {
    const before = await getT(welcome);
    const r = await t.act<{ message: string }>("useFooter", { id: welcome }, t.owner);
    assert.match(r.message, /^Added the email footer "Email footer" to "Welcome"\. Change its wording or look under Marketing, Email footer/);
    const list = await t.A.get("/store/templates.footer", t.owner);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const footers = list.body.things;
    assert.equal(footers.length, 1);
    footerId = footers[0].id;
    const f = (await t.A.get(`/store/templates.footer/${footerId}`, t.owner)).body.thing.data;
    const plain = (v: any) => (typeof v === "string" ? v : v.text);
    assert.match(plain(f.html), /<p>\{\{business\.name\}\}<br>\{\{business\.address\}\}<\/p><p>You are getting this email because you agreed to hear from \{\{business\.name\}\}\. To stop, <a href="\{\{unsubscribe_url\}\}">unsubscribe<\/a>\.<\/p>/);
    assert.equal(plain(f.text), "{{business.name}}\n{{business.address}}\n\nYou are getting this email because you agreed to hear from {{business.name}}. To stop, open {{unsubscribe_url}}");
    const after = await getT(welcome);
    assert.equal(after.html, before.html.replace("</body>", `<!-- templates:footer -->${plain(f.html)}<!-- /templates:footer --></body>`));
    assert.equal(after.text, `${before.text}\n\n-- \n${plain(f.text)}`);
    // A second press does not stack a second footer, and makes no second one.
    assert.doesNotMatch((await t.act<{ message: string }>("useFooter", { id: welcome }, t.owner)).message, /Change its wording/);
    assert.deepEqual(await getT(welcome), after);
    assert.equal((await t.A.get("/store/templates.footer", t.owner)).body.things.length, 1);
  });

  test("the preview leaves the footer's placeholders as written: the kernel fills them when each email goes", async () => {
    const p = await t.act<{ html: string }>("templatePreview", { id: welcome });
    assert.match(p.html, /<a href="\{\{unsubscribe_url\}\}">unsubscribe<\/a>/);
    assert.match(p.html, /\{\{business\.name\}\}/);
  });

  test("Update every template puts the edited footer on each template that uses it, and leaves the others alone", async () => {
    const other = (await t.A.post("/store/templates.template", { name: "Other", data: { subject: "S", html: "<p>Other</p>", text: "Other" } }, t.owner)).body.thing.id;
    const saved = await t.A.post(`/store/templates.footer/${footerId}`, { data: { html: `<p class="f">{{business.name}} · <a href="{{unsubscribe_url}}">Leave</a></p>`, text: "{{business.name}}\nLeave: {{unsubscribe_url}}" } }, t.owner);
    assert.ok([200, 201].includes(saved.status), JSON.stringify(saved.body));
    const r = await t.act<{ message: string }>("applyFooter", { id: footerId }, t.owner);
    assert.match(r.message, /^Updated the footer on 1 template\./);
    const w = await getT(welcome);
    assert.ok(w.html.endsWith(`<!-- templates:footer --><p class="f">{{business.name}} · <a href="{{unsubscribe_url}}">Leave</a></p><!-- /templates:footer --></body></html>`), w.html);
    assert.equal(w.html.split("templates:footer").length - 1, 2, "one footer");
    assert.equal(w.text, "Hello {{first_name}}, see you soon.\n\n-- \n{{business.name}}\nLeave: {{unsubscribe_url}}");
    assert.deepEqual(await getT(other), { name: "Other", subject: "S", html: "<p>Other</p>", text: "Other" });
    assert.equal((await t.tryAct("applyFooter", { id: footerId })).status, 403, "Staff may not");
  });
});
