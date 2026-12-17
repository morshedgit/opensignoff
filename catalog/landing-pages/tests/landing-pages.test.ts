// The catalog plugin landing-pages (docs/catalog.md): the bundle validates,
// it previews in the sandbox, installs from the catalog with sign-off, and
// its actions do what they say through the kernel API. Sample data is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

const KIND = "landing-pages.page";
const HTML = "<!doctype html><html><head><title>Spring offer</title></head><body><h1>Spring offer</h1><p>Book a visit this month.</p></body></html>";

let t: CatalogTestKernel;
let pageId = "";

before(async () => {
  t = await catalogTestKernel("landing-pages", { vars: { PUBLIC_ORIGIN: "https://example.com" } });
  await t.installFromCatalog();
  const r = await t.A.post(`/store/${KIND}`, { name: "Spring offer", data: { path: "/spring-offer", title: "Spring offer", html: HTML, status: "draft" } }, t.owner);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  pageId = r.body.thing.id;
});

after(async () => {
  await t?.stop();
});

const status = async (id: string) => {
  const r = await t.A.get(`/store/${KIND}/${id}`, t.owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.thing.data.status;
};
const live = async () => (await t.A.get("/pages", t.owner)).body.pages.map((p: { path: string }) => p.path);

describe("landing-pages: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "landing-pages");
    assert.deepEqual(p.ui.map((x) => x.id), ["overview", "preview"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "landing-pages");
    assert.equal(e.state, "catalog");
  });
});

describe("landing-pages: its actions", () => {
  test("a page with no HTML is never stored, so never published; bad input and unknown ids are refused", async () => {
    const r = await t.A.post(`/store/${KIND}`, { name: "Empty", data: { path: "/empty", title: "Empty", html: "" } }, t.owner);
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(r.body.error.message, /html is required/);
    const bad = await t.tryAct("publishPage", { id: "" }, t.owner);
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    const unknown = await t.tryAct("publishPage", { id: "no-such-page" }, t.owner);
    assert.notEqual(unknown.status, 200, JSON.stringify(unknown.body));
    assert.match(JSON.stringify(unknown.body), /No page has that id/);
    assert.deepEqual(await live(), []);
  });

  test("Staff may not ask to publish", async () => {
    const r = await t.tryAct("publishPage", { id: pageId });
    assert.equal(r.status, 403, JSON.stringify(r.body));
  });

  test("publishPage makes a ticket and publishes nothing until a yes; a second ask is refused", async () => {
    const r = await t.act("publishPage", { id: pageId }, t.owner);
    assert.match(r.message, /Asked to publish \/spring-offer\. It waits in Approvals\./);
    assert.equal(typeof r.approvalId, "string");
    assert.equal(await status(pageId), "pending_approval");
    assert.ok(!(await live()).includes("/spring-offer"));
    const again = await t.tryAct("publishPage", { id: pageId }, t.owner);
    assert.notEqual(again.status, 200, JSON.stringify(again.body));
    assert.match(JSON.stringify(again.body), /already waiting for approval/);

    const d = await t.decide(r.approvalId, "approve");
    assert.equal(d.status, 200, JSON.stringify(d.body));
    await t.until("the page to be live", async () => (await status(pageId)) === "live");
    assert.ok((await live()).includes("/spring-offer"));
    const s = await t.act("pageStats", {});
    assert.deepEqual(s, { signups7d: 0, signupsTotal: 0, livePages: 1 });
  });

  test("unpublishPage takes the page down at once", async () => {
    const r = await t.act("unpublishPage", { id: pageId }, t.owner);
    assert.equal(r.message, "Took /spring-offer down.");
    assert.equal(await status(pageId), "taken_down");
    assert.ok(!(await live()).includes("/spring-offer"));
    const again = await t.act("unpublishPage", { id: pageId }, t.owner);
    assert.equal(again.message, "It was not live.");
  });
});
