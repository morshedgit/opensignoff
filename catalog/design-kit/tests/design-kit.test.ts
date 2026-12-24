// The catalog plugin design-kit (docs/catalog.md): it validates, installs
// from the catalog with sign-off, and once installed the app passes its
// stylesheet to what plugins draw. Turned off, nothing of it is passed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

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
    await t.installFromCatalog();
    assert.equal((await t.A.get("/appearance", t.owner)).body.kit.plugin, "design-kit");
    const off = await t.A.post("/appearance", { slot: "kit", plugin: null }, t.owner);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await t.A.get("/appearance", t.owner)).body.kit, null);
  });
});
