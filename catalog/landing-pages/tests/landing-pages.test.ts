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
    // Issue #467: nothing to configure, so no pages; what the kinds show is
    // in the components list, shown only under the kinds' menu entries.
    assert.deepEqual(p.ui, []);
    assert.deepEqual(p.components?.map((x) => x.id), ["stat-signups", "stat-live", "stat-total", "page-preview", "page-empty"]);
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

  // A store value as the API gives it (a person's text is wrapped).
const text = (v: unknown) => (v && typeof v === "object" && "text" in v ? (v as { text: unknown }).text : v);

  // Issue #428 (F-12): the path field stays editable while a page is live;
  // the take-down must use the address that went live, not the edited path.
  test("a live page whose path was edited is taken down at the address that went live; a publish at the new path waits for the take-down", async () => {
    const made = await t.A.post(`/store/${KIND}`, { name: "Summer", data: { path: "/summer", title: "Summer", html: HTML, status: "draft" } }, t.owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.thing.id;
    const asked = await t.act("publishPage", { id }, t.owner);
    assert.equal((await t.decide(asked.approvalId, "approve")).status, 200);
    await t.until("the page to be live", async () => (await status(id)) === "live");
    const thing = async () => (await t.A.get(`/store/${KIND}/${id}`, t.owner)).body.thing;
    assert.equal(text((await thing()).data.publishedPath), "/summer", "kept from the kernel's answer");
    // Someone edits the path while it is live.
    const edit = await t.A.post(`/store/${KIND}/${id}`, { data: { path: "/summer-sale" } }, t.owner);
    assert.ok(edit.status === 200, JSON.stringify(edit.body));
    const re = await t.tryAct("publishPage", { id }, t.owner);
    assert.notEqual(re.status, 200, JSON.stringify(re.body));
    assert.match(JSON.stringify(re.body), /live at \/summer\. Take it down before you publish it at \/summer-sale/);
    assert.ok((await live()).includes("/summer"));
    const down = await t.act("unpublishPage", { id }, t.owner);
    assert.equal(down.message, "Took /summer down.");
    assert.ok(!(await live()).includes("/summer"), "the address that went live is down");
    const after = await thing();
    assert.equal(text(after.data.status), "taken_down");
    assert.ok(!after.data.publishedPath);
    // Taken down elsewhere first (the Pages screen): the card says so, not "Took ... down".
    const asked2 = await t.act("publishPage", { id }, t.owner);
    assert.equal((await t.decide(asked2.approvalId, "approve")).status, 200);
    await t.until("the page to be live again", async () => (await status(id)) === "live");
    assert.equal(text((await thing()).data.publishedPath), "/summer-sale");
    assert.equal((await t.A.post("/pages/unpublish", { path: "/summer-sale" }, t.owner)).status, 200);
    const gone = await t.act("unpublishPage", { id }, t.owner);
    assert.equal(gone.message, "/summer-sale was not live any more.");
    assert.equal(await status(id), "taken_down");
  });
});

// Issue #428 (F-17): the MCP tools that change the store and the live pages
// with no sign-off, as an AI client uses them on this plugin's pages: an
// Owner's token may, a Staff token may not, even by name.
describe("landing-pages: over MCP", () => {
  test("save_thing, unpublish_page and delete_thing: Staff is refused and nothing changes; an Owner's token does each", async () => {
    const owner = await t.mcp(t.owner);
    const staff = await t.mcp(t.staff);
    const saved = await t.tool(owner, "save_thing", { kind: KIND, name: "Autumn", data: { path: "/autumn", title: "Autumn", html: HTML, status: "draft" } });
    assert.equal(saved.isError, false, JSON.stringify(saved.value));
    const id = saved.value.thing.id;
    const asked = await t.act("publishPage", { id }, t.owner);
    assert.equal((await t.decide(asked.approvalId, "approve")).status, 200);
    await t.until("the page to be live", async () => (await live()).includes("/autumn"));

    for (const [tool, args] of [
      ["save_thing", { kind: KIND, id, data: { title: "Changed by staff" } }],
      ["unpublish_page", { path: "/autumn" }],
      ["delete_thing", { kind: KIND, id }],
    ] as const) {
      const r = await t.tool(staff, tool, args);
      assert.equal(r.isError, true, `${tool}: ${JSON.stringify(r.value)}`);
      assert.equal(r.value.error.code, "auth.forbidden", tool);
    }
    assert.ok((await live()).includes("/autumn"), "still live");
    assert.equal((await t.A.get(`/store/${KIND}/${id}`, t.owner)).body.thing.data.title.text, "Autumn");

    const down = await t.tool(owner, "unpublish_page", { path: "/autumn" });
    assert.equal(down.isError, false, JSON.stringify(down.value));
    assert.equal(down.value.ok, true);
    assert.ok(!(await live()).includes("/autumn"));
    const again = await t.tool(owner, "unpublish_page", { path: "/autumn" });
    assert.equal(again.isError, true, "nothing is live there any more");

    const del = await t.tool(owner, "delete_thing", { kind: KIND, id });
    assert.equal(del.isError, false, JSON.stringify(del.value));
    assert.equal((await t.A.get(`/store/${KIND}/${id}`, t.owner)).status, 404);
  });
});
