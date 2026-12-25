// The catalog plugin design-kit (docs/catalog.md): it validates, installs
// from the catalog with sign-off, and once installed the app passes its
// stylesheet to what plugins draw. Turned off, nothing of it is passed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { bundle } from "../../../scripts/kit.ts";

let t: CatalogTestKernel;

before(async () => {
  t = await catalogTestKernel("design-kit");
});
after(async () => {
  await t?.stop();
});

describe("design-kit", () => {
  test("validates, and every colour in it is a token", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
    assert.doesNotMatch(t.bundle["kit.css"], /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  test("every part in its README is in the stylesheet", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    for (const [, name] of readme.matchAll(/`(kit-[a-z-]+)`/g)) assert.ok(t.bundle["kit.css"].includes(`.${name}`), name);
  });

  test("installing it makes it the kit in use, and an Owner can turn it off", async () => {
    // A plugin that draws a View and cards.
    const b = bundle({
      name: "drawer", scopes: ["store.write"],
      actions: [],
    });
    const m = JSON.parse(b["manifest.json"]);
    m.actions = ["look", "cards"].map((name) => ({ name, kind: "query", description: "Draws.", inputSchema: { type: "object", additionalProperties: false, properties: name === "cards" ? { ids: { type: "array", items: { type: "string" } } } : {} } }));
    m.store = { kinds: [{ name: "note", title: "Note", plural: "Notes", description: "A note.", list: { columns: ["subject"], view: "cards", card: "cards" }, fields: [{ name: "subject", title: "Subject", type: "text", required: true }] }] };
    b["manifest.json"] = JSON.stringify(m);
    b["ui.json"] = JSON.stringify({ contractVersion: "0.7", pages: [{ id: "main", title: "Main", components: [{ type: "View", id: "look", title: "Look", source: "look" }] }] });
    b["worker.ts"] = 'export default { actions: { async look() { return { html: "<p>Hi</p>" }; }, async cards(input) { return { cards: Object.fromEntries(input.ids.map((id) => [id, { html: "<p>Card</p>" }])) }; } } };';
    const asked = await t.k.post("/test/plugins/install", { bundle: b });
    assert.equal(asked.status, 202, JSON.stringify(asked.body));
    await t.decide(asked.body.ticket.approvalId, "approve");
    const saved = await t.A.post("/store/drawer.note", { name: "One", data: { subject: "One" } }, t.owner);
    const id = saved.body.thing?.id ?? saved.body.id;
    const drawn = async () => ({
      view: String((await t.A.get("/plugins/drawer/views/look", t.owner)).body),
      cards: (await t.A.post("/kinds/drawer.note/cards", { ids: [id] }, t.owner)).body as { build: string; kit: string },
      kind: (await t.A.get("/kinds", t.owner)).body.kinds.find((x: { name: string }) => x.name === "drawer.note").build as string,
    });
    const before = await drawn();
    assert.doesNotMatch(before.view, /\.kit-card/);
    assert.equal(before.cards.kit, "");
    await t.installFromCatalog();
    // The kit is in what cards are kept by, so a change of it draws them again.
    const on = await drawn();
    assert.match(on.view, /\.kit-card/);
    assert.match(on.cards.kit, /\.kit-card/);
    assert.equal(on.cards.build, on.kind);
    assert.notEqual(on.kind, before.kind);
    assert.equal((await t.A.get("/appearance", t.owner)).body.kit.plugin, "design-kit");
    const off = await t.A.post("/appearance", { slot: "kit", plugin: null }, t.owner);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await t.A.get("/appearance", t.owner)).body.kit, null);
    assert.deepEqual(await drawn(), before);
  });
});
