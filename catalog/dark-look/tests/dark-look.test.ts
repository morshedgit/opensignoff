// The catalog plugin dark-look (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and once
// installed it is the app's theme and layout (docs/kernel.md section 26). It
// has no actions, so its checks are about appearance.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

let t: CatalogTestKernel;

before(async () => {
  t = await catalogTestKernel("dark-look");
  await t.installFromCatalog();
});

after(async () => {
  await t?.stop();
});

const css = async () => {
  const r = await t.A.get("/theme.css");
  assert.equal(r.status, 200);
  return String(r.body);
};

describe("dark-look: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "dark-look");
    assert.deepEqual(p.ui.map((x) => x.id), []);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "dark-look");
    assert.equal(e.state, "catalog");
  });
});

describe("dark-look: the look it gives the app", () => {
  test("installed, it is the active theme and layout, dark by default", async () => {
    const a = (await t.A.get("/appearance", t.staff)).body;
    assert.equal(a.theme.plugin, "dark-look");
    assert.equal(a.theme.mode, "dark");
    assert.equal(a.layout.plugin, "dark-look");
    assert.deepEqual(a.layout.sections, [{ name: "Marketing", icon: "mega" }, { name: "Website", icon: "layers" }]);
  });

  test("the stylesheet carries its accent and background colours in both modes", async () => {
    const sheet = await css();
    assert.match(sheet, /--os-bg: #f4f4f5;[^}]*--os-accent: #0369a1;/);
    assert.match(sheet, /--os-bg: #09090b;[^}]*--os-accent: #38d4f0;/);
    assert.match(sheet, /fonts\.googleapis\.com\/css2\?family=Geist/);
  });

  test("Staff may not switch the theme", async () => {
    assert.equal((await t.A.post("/appearance", { slot: "theme", plugin: null }, t.staff)).status, 403);
    assert.equal((await t.A.get("/appearance", t.owner)).body.theme.plugin, "dark-look");
  });

  test("the Owner switches back to the app's own theme, and to it again", async () => {
    assert.equal((await t.A.post("/appearance", { slot: "theme", plugin: null }, t.owner)).status, 200);
    assert.equal((await t.A.get("/appearance", t.owner)).body.theme, null);
    assert.doesNotMatch(await css(), /--os-/);
    assert.equal((await t.A.post("/appearance", { slot: "theme", plugin: "dark-look" }, t.owner)).status, 200);
    assert.match(await css(), /--os-accent: #38d4f0;/);
  });
});
