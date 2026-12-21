// The catalog plugin segments (docs/catalog.md): the bundle validates, it
// previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

let t: CatalogTestKernel;
const ids: Record<string, string> = {};

before(async () => {
  t = await catalogTestKernel("segments");
  await t.installFromCatalog();
  for (const [key, email, tags] of [["ann", "ann@example.com", ["newsletter", "vip"]], ["bob", "bob@example.com", ["newsletter"]], ["cy", "cy@example.com", []]] as const) {
    ids[key] = await t.saveContact({ name: key, email, tags: [...tags] });
  }
});

after(async () => {
  await t?.stop();
});

describe("segments: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "segments");
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-segments", "stat-people", "segment-empty"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "segments");
    assert.equal(e.state, "catalog");
    assert.equal(e.offer, null);
  });
});

describe("segments: its actions", () => {
  test("createSegment lists people by email, counts members, and names the ones not in contacts", async () => {
    const r = await t.act("createSegment", { name: "Listed", emails: "ann@example.com, nobody@example.com" }, t.owner);
    assert.match(r.message, /Created "Listed" with 1 member\. Not in your contacts: nobody@example\.com\./);
    ids.listed = r.id;
    const m = await t.act("segmentMembers", { segmentId: r.id });
    assert.deepEqual(m, { count: 1, ids: [ids.ann] });
  });

  test("a tag rule adds everyone with all the tags", async () => {
    const r = await t.act("createSegment", { name: "Newsletter", tags: "newsletter" }, t.owner);
    const m = await t.act("segmentMembers", { segmentId: r.id });
    assert.deepEqual([...m.ids].sort(), [ids.ann, ids.bob].sort());
    const people = await t.act("segmentPeople", { id: r.id });
    assert.deepEqual(people.rows.map((x: { how: string }) => x.how), ["By rule", "By rule"]);
  });

  test("changePeople adds and removes listed people; Staff may not", async () => {
    const add = await t.act("changePeople", { id: ids.listed, change: "Add them", emails: "cy@example.com" }, t.owner);
    assert.match(add.message, /Added 1 person\. The segment has 2 now\./);
    const rm = await t.act("changePeople", { id: ids.listed, change: "Remove them", emails: "ann@example.com" }, t.owner);
    assert.match(rm.message, /Took off 1 person\. The segment has 1 now\./);
    const refused = await t.tryAct("changePeople", { id: ids.listed, change: "Add them", emails: "ann@example.com" });
    assert.equal(refused.status, 403);
  });

  test("input the schema does not allow is refused", async () => {
    const r = await t.tryAct("createSegment", { name: "" }, t.owner);
    assert.equal(r.status, 400);
  });

  test("segmentStats counts segments and different people", async () => {
    const s = await t.act("segmentStats", {});
    assert.equal(s.segments, 2);
    assert.equal(s.people, 3);
  });
});
