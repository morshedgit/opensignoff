// Issue #288: image fields, card covers, meta chips and people, and the
// kernel's Media screen (docs/store.md section 1, docs/kernel.md section 25,
// docs/shell.md section 3g).
//
// The first part runs the kernel: an image field holds a stored raster
// image, a list answers the images, link names and people it shows, a plugin
// reads image fields only on its own kinds, the files list, where a file is
// used, and delete refused while a live page or an approved email uses it.
// The second part renders the shell against a small client: the picker and
// upload, covers, chips and avatars, the Media screen, and that the new CSS
// uses only theme variables whose pairs pass AA in light and dark.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { contrast } from "../contract/v0/theme.ts";
import type { KernelClient, KindInfo, MediaFile, ThingInfo, ThingRefs } from "../src/shell/client.ts";
import { MediaView } from "../src/shell/media-view.ts";
import { parseHash } from "../src/shell/routes.ts";
import { sidebar } from "../src/shell/nav.ts";
import { StoreView } from "../src/shell/store-view.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
const PDF = Buffer.from("%PDF-1.4\n%test\n");

const GALLERY = "gallery";
const READER = "gallery-reader";
const POST_KIND = {
  name: "post",
  title: "Post",
  plural: "Posts",
  fields: [
    { name: "photo", title: "Photo", type: "image" },
    { name: "status", title: "Status", type: "choice", options: ["draft", "live"] },
    { name: "when", title: "When", type: "date" },
    { name: "venue", title: "Venue", type: "link", to: "venue" },
    { name: "people", title: "Guests", type: "json" },
    { name: "seats", title: "Seats", type: "number" },
  ],
  list: { view: "cards", cover: "photo", meta: ["status", "when", "venue"], people: "people" },
};
const VENUE_KIND = { name: "venue", title: "Venue", plural: "Venues", fields: [{ name: "city", title: "City", type: "text" }] };
// An approvable kind with an image field: the image is on the card and
// becomes public at the yes.
const PROMO_KIND = {
  name: "promo",
  title: "Promo",
  plural: "Promos",
  fields: [
    { name: "subject", title: "Subject", type: "text", required: true },
    { name: "html", title: "HTML", type: "longtext", required: true },
    { name: "text", title: "Text", type: "longtext", required: true },
    { name: "to", title: "To", type: "json", required: true },
    { name: "photo", title: "Photo", type: "image" },
  ],
  approval: { purpose: "transactional", card: { fields: ["subject"] }, audience: "to" },
};

function withStore(b: Bundle, kinds: unknown[]): Bundle {
  const m = JSON.parse(b["manifest.json"]);
  m.store = { kinds };
  return { ...b, "manifest.json": JSON.stringify(m) };
}
const galleryBundle = (kinds: unknown[] = [POST_KIND, VENUE_KIND, PROMO_KIND]) => withStore(bundle({ name: GALLERY, scopes: ["store.write", "gate.send", "gate.publish", "crm.contacts.write"] }), kinds);
const storeErrors = (kinds: unknown[]) => validateBundle(galleryBundle(kinds)).errors.map((e) => `${e.code} ${e.path} ${e.message}`);

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  staff = await A.addUser(owner, "staff", "s@example.test");
  await install(galleryBundle());
  await install(bundle({ name: READER, scopes: ["store.read"] }));
});
after(async () => {
  await k?.stop();
});

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body.result as { ok: boolean; value?: any; error?: string };
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function uploaded(who: Session, bytes: Buffer, name: string) {
  const r = await A.upload(who, bytes, name);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.file as { id: string; name: string; publicPath: string };
}
async function approve(id: string) {
  const c = await A.get(`/approvals/${id}`, owner);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.body.approval.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return c.body.approval;
}

describe("the image field type and the card declarations in the contract", () => {
  test("a kind with an image field, a cover, meta and people validates", () => {
    assert.deepEqual(storeErrors([POST_KIND, VENUE_KIND]), []);
  });

  test("negative: a cover that is not an image field, a meta of another type, people of another type, and more than 3 meta are refused", () => {
    const bad = (list: Record<string, unknown>) => storeErrors([{ ...POST_KIND, list: { view: "cards", ...list } }, VENUE_KIND]);
    assert.ok(bad({ cover: "status" }).some((e) => e.includes("/list/cover") && e.includes("image fields")), String(bad({ cover: "status" })));
    assert.ok(bad({ cover: "nothing" }).some((e) => e.includes("/list/cover")));
    assert.ok(bad({ meta: ["photo"] }).some((e) => e.includes("/list/meta/0")));
    assert.ok(bad({ people: "when" }).some((e) => e.includes("/list/people")));
    assert.ok(bad({ people: "seats" }).length === 0, "a number field is a count");
    assert.ok(bad({ meta: ["status", "when", "venue", "seats"] }).some((e) => e.includes("/list/meta")), "at most 3");
    assert.ok(storeErrors([{ ...VENUE_KIND, fields: [{ name: "pic", title: "Pic", type: "picture" }] }]).length > 0, "an unknown type is still refused");
  });

  test("a kind may be an entry of Media; negative: not of an area that is the app's alone", () => {
    assert.deepEqual(storeErrors([{ ...VENUE_KIND, menu: { section: "media" } }]), []);
    const errs = storeErrors([{ ...VENUE_KIND, menu: { section: "approvals" } }]);
    assert.ok(errs.some((e) => e.startsWith("manifest.menu") && e.includes("app's own sections")), String(errs));
  });
});

describe("an image field in the store", () => {
  test("holds a stored raster image; a PDF, an unknown id and anything else are refused", async () => {
    const png = await uploaded(owner, PNG, "hero.png");
    const pdf = await uploaded(owner, PDF, "menu.pdf");
    const save = (photo: unknown) => A.post(`/store/${GALLERY}.post`, { name: "Spring", data: { photo } }, owner);
    const ok = await save(png.id);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.thing.data.photo, png.id, "the id, not wrapped as text");
    assert.equal(ok.body.refs.files[png.id].name, "hero.png");
    for (const v of [pdf.id, "00000000-0000-4000-8000-000000000000", "hero.png", 7]) {
      const r = await save(v);
      assert.equal(r.status, 422, `${v}: ${JSON.stringify(r.body)}`);
    }
  });

  test("the list answers each image, the meta links' names and the people's names, so cards need no request each", async () => {
    const png = await uploaded(owner, PNG, "cover.png");
    const venue = await A.post(`/store/${GALLERY}.venue`, { name: "Main Hall", data: { city: "Example City" } }, owner);
    const ann = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "ann@example.com", name: "Ann Lee" }])).contact.id;
    const bo = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "bo@example.com", name: "Bo Ray" }])).contact.id;
    const made = await A.post(`/store/${GALLERY}.post`, { name: "Gala", data: { photo: png.id, status: "live", when: "2026-12-24", venue: venue.body.thing.id, people: [ann, bo] } }, owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const kinds = await A.get("/kinds", owner);
    const post = kinds.body.kinds.find((x: any) => x.name === `${GALLERY}.post`);
    assert.deepEqual([post.list.cover, post.list.meta, post.list.people, post.list.view], ["photo", ["status", "when", "venue"], "people", "cards"]);
    const list = await A.get(`/store/${GALLERY}.post`, staff);
    assert.equal(list.status, 200);
    assert.equal(list.body.refs.files[png.id].contentType, "image/png");
    assert.equal(list.body.refs.things[venue.body.thing.id].text, "Main Hall");
    assert.deepEqual([list.body.refs.contacts[ann].name.text, list.body.refs.contacts[bo].name.text], ["Ann Lee", "Bo Ray"]);
  });

  test("a plugin reads image fields only on its own kinds; MEDIA needs no new scope for the app to show them", async () => {
    const png = await uploaded(owner, PNG, "own.png");
    const t = await stub(GALLERY, "STORE", "save", [`${GALLERY}.post`, { name: "Own", data: { photo: png.id, status: "draft" } }]);
    assert.equal((await stub(GALLERY, "STORE", "get", [`${GALLERY}.post`, t.id])).data.photo, png.id, "its own kind: the id");
    const other = await stub(READER, "STORE", "get", [`${GALLERY}.post`, t.id]);
    assert.equal(other.data.photo, undefined, "another plugin's kind: left out");
    assert.equal(other.data.status, "draft", "the other fields stay");
    assert.ok(!(await stub(READER, "STORE", "list", [`${GALLERY}.post`])).things.some((x: any) => x.data.photo !== undefined));
  });

  test("an approvable item's image field is on its card and public after the yes", async () => {
    const png = await uploaded(owner, PNG, "promo.png");
    const to = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "promo@example.com" }])).contact.id;
    const item = await stub(GALLERY, "STORE", "save", [`${GALLERY}.promo`, { name: "Promo", data: { subject: "Hi", html: "<p>Hi</p>", text: "Hi", to: [to], photo: png.id } }]);
    const ticket = await stub(GALLERY, "GATE", "ask", [{ item: item.id }]);
    const c = await approve(ticket.approvalId);
    assert.deepEqual(c.payload.files.map((f: any) => f.id), [png.id], "on the card before the yes");
    assert.equal((await A.get(`/files/${png.id}/info`, owner)).body.file.public, true);
  });
});

describe("the files list, where a file is used, and delete", () => {
  test("any role lists the files with type and text filters", async () => {
    await uploaded(owner, PDF, "price-list.pdf");
    const all = await A.get("/files", staff);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.ok(all.body.files.length >= 2);
    const pdfs = await A.get("/files?type=pdf&text=price", staff);
    assert.deepEqual(pdfs.body.files.map((f: any) => f.name), ["price-list.pdf"]);
    assert.ok((await A.get("/files?type=image", staff)).body.files.every((f: any) => f.contentType.startsWith("image/")));
    assert.equal((await A.get("/files?type=video", staff)).status, 400);
    assert.equal((await A.get("/files", null)).status, 401);
  });

  test("an unused file is deleted by an Owner: its row and its bytes go", async () => {
    const f = await uploaded(owner, PNG, "spare.png");
    const info = await A.get(`/files/${f.id}/info`, owner);
    assert.deepEqual([info.body.uses.pages, info.body.uses.things, info.body.uses.inUse], [[], [], null]);
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, staff)).status, 403, "Staff cannot delete");
    const r = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await A.get(`/files/${f.id}/info`, owner)).status, 404);
    assert.equal((await A.get(`/files/${f.id}`, owner)).status, 404);
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, owner)).status, 404);
  });

  test("a file only a thing's image field holds is listed where it is used, can be deleted, and then shows as gone; the thing still saves", async () => {
    const f = await uploaded(owner, PNG, "card.png");
    const t = await A.post(`/store/${GALLERY}.post`, { name: "Card", data: { photo: f.id } }, owner);
    const uses = (await A.get(`/files/${f.id}/info`, owner)).body.uses;
    assert.deepEqual([uses.things.map((x: any) => [x.id, x.approval]), uses.inUse], [[[t.body.thing.id, null]], null]);
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, owner)).status, 200);
    const read = await A.get(`/store/${GALLERY}.post/${t.body.thing.id}`, owner);
    assert.equal(read.body.thing.data.photo, f.id, "the id stays");
    assert.equal(read.body.refs.files[f.id], undefined, "the app shows it as gone");
    const again = await A.post(`/store/${GALLERY}.post/${t.body.thing.id}`, { data: { status: "live" } }, owner);
    assert.equal(again.status, 200, JSON.stringify(again.body));
  });

  test("a file in a page waiting for sign-off or live is refused until the page is taken down", async () => {
    const f = await uploaded(owner, PNG, "page-hero.png");
    const t = await stub(GALLERY, "GATE", "publish", [{ path: "/media-ui", title: "Hello", html: `<img src="${f.publicPath}" alt="x">` }]);
    assert.match((await A.get(`/files/${f.id}/info`, owner)).body.uses.inUse, /page \/media-ui waiting for sign-off/);
    const waiting = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(waiting.status, 409, JSON.stringify(waiting.body));
    assert.match(waiting.body.error.message, /waiting for sign-off/);
    await approve(t.approvalId);
    const info = await A.get(`/files/${f.id}/info`, staff);
    assert.deepEqual(info.body.uses.pages.map((p: any) => [p.path, p.title.text]), [["/media-ui", "Hello"]]);
    assert.match(info.body.uses.inUse, /\/media-ui/);
    const refused = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "file.in_use");
    assert.equal((await A.get(`/files/${f.id}`, owner)).status, 200, "still there");
    assert.equal(await stub(GALLERY, "GATE", "unpublish", ["/media-ui"]), true);
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, owner)).status, 200, "taken down: it can go");
  });

  test("a file in an email waiting for sign-off or approved is refused until the approval is withdrawn; a thing's image field shows where it is used", async () => {
    const f = await uploaded(owner, PNG, "mail-hero.png");
    const to = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "mail-hero@example.com" }])).contact.id;
    const item = await stub(GALLERY, "STORE", "save", [`${GALLERY}.promo`, { name: "Winter", data: { subject: "Winter", html: `<img src="https://example.com${f.publicPath}" alt="w">`, text: "Winter", to: [to] } }]);
    const ticket = await stub(GALLERY, "GATE", "ask", [{ item: item.id }]);
    const pending = (await A.get(`/files/${f.id}/info`, owner)).body.uses;
    assert.deepEqual(pending.things.map((t: any) => [t.id, t.approval]), [[item.id, "pending"]]);
    assert.match(pending.inUse, /waiting for sign-off \(gallery\.promo\)/);
    const early = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(early.status, 409, JSON.stringify(early.body));
    await approve(ticket.approvalId);
    const uses = (await A.get(`/files/${f.id}/info`, owner)).body.uses;
    assert.deepEqual(uses.things.map((t: any) => [t.name.text, t.approval]), [["Winter", "active"]]);
    const refused = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /approved email/);
    const w = await A.post(`/approvals/${ticket.approvalId}/withdraw`, {}, owner);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, owner)).status, 200);
  });
});

describe("an action's image input (issue #289's input list)", () => {
  test("validates, and the kernel takes only a stored raster image, as an image field does", async () => {
    const b = bundle({ name: "poster" });
    const m = JSON.parse(b["manifest.json"]);
    const v = m.actions.find((a: any) => a.name === "version");
    v.inputSchema = { type: "object", additionalProperties: false, properties: { id: { type: "string" }, picture: { type: "string" } }, required: ["picture"] };
    v.input = [{ name: "picture", title: "Picture", type: "image", required: true }];
    const poster = { ...b, "manifest.json": JSON.stringify(m) };
    assert.deepEqual(validateBundle(poster).errors, []);
    await install(poster);
    const png = await uploaded(owner, PNG, "poster.png");
    const pdf = await uploaded(owner, Buffer.from("%PDF-1.4\n%%EOF\n"), "poster.pdf");
    const run = (picture: unknown) => A.post("/plugins/poster/actions/version", { input: { id: "x", picture } }, owner);
    for (const bad of [pdf.id, "00000000-0000-4000-8000-000000000000", "not-an-id"]) {
      const r = await run(bad);
      assert.equal(r.status, 400, `${bad}: ${JSON.stringify(r.body)}`);
      assert.match(JSON.stringify(r.body), /picture/);
    }
    assert.equal((await run("")).status, 400, "required");
    const ok = await run(png.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

describe("a file gone before the yes", () => {
  const resultOf = async (id: string) => JSON.stringify((await k.get(`/test/approvals/${id}`)).body);

  test("a page whose card listed it is not published, with a notice naming it", async () => {
    const f = await uploaded(owner, PNG, "vanished-page.png");
    const t = await stub(GALLERY, "GATE", "publish", [{ path: "/media-gone", title: "Gone", html: `<img src="${f.publicPath}" alt="x">` }]);
    assert.equal((await k.post(`/test/files/${f.id}/vanish`, {})).body.ok, true);
    await approve(t.approvalId);
    assert.match(await resultOf(t.approvalId), /vanished-page\.png on the card is no longer in Media, so nothing was published/);
    assert.equal((await k.get("/test/pages/live?path=/media-gone")).body.page, null, "not published");
  });

  test("an email item whose card listed it is not made active, with a notice naming it", async () => {
    const f = await uploaded(owner, PNG, "vanished-mail.png");
    const to = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "vanished@example.com" }])).contact.id;
    const item = await stub(GALLERY, "STORE", "save", [`${GALLERY}.promo`, { name: "Vanished", data: { subject: "V", html: `<img src="https://example.com${f.publicPath}" alt="v">`, text: "V", to: [to] } }]);
    const ticket = await stub(GALLERY, "GATE", "ask", [{ item: item.id }]);
    assert.equal((await k.post(`/test/files/${f.id}/vanish`, {})).body.ok, true);
    await approve(ticket.approvalId);
    assert.match(await resultOf(ticket.approvalId), /vanished-mail\.png on the card is no longer in Media, so nothing will be sent/);
    const status = await stub(GALLERY, "GATE", "status", [{ item: item.id }]);
    assert.notEqual(status?.state, "active", JSON.stringify(status));
  });
});

describe("every use counts, not the 20 shown", () => {
  test("an approved email still holds the file when 21 newer things hold it too", async () => {
    const f = await uploaded(owner, PNG, "many.png");
    const to = (await stub(GALLERY, "CRM", "upsertContact", [{ email: "many@example.com" }])).contact.id;
    const item = await stub(GALLERY, "STORE", "save", [`${GALLERY}.promo`, { name: "Old promo", data: { subject: "Old", html: `<img src="https://example.com${f.publicPath}" alt="o">`, text: "Old", to: [to] } }]);
    await approve((await stub(GALLERY, "GATE", "ask", [{ item: item.id }])).approvalId);
    for (let i = 0; i < 21; i++) {
      const r = await A.post(`/store/${GALLERY}.post`, { name: `Newer ${i}`, data: { photo: f.id } }, owner);
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    const uses = (await A.get(`/files/${f.id}/info`, owner)).body.uses;
    assert.equal(uses.things.length, 20, "the list shown is capped");
    assert.ok(!uses.things.some((t: any) => t.id === item.id), "the approved item is not among the 20 shown");
    assert.match(uses.inUse, /approved email \(gallery\.promo\)/);
    const r = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal((await A.get(`/files/${f.id}`, owner)).status, 200, "still there");
  });

  test("an installed theme's logo holds the file", async () => {
    const f = await uploaded(owner, PNG, "brand.png");
    const theme = {
      colors: {
        light: { background: "#f6fbff", surface: "#ffffff", text: "#0b1f33", muted: "#3d5368", accent: "#0b5cad", danger: "#a1191b", success: "#1b6b3a", border: "#c9d8e6" },
        dark: { background: "#07131f", surface: "#0e2133", text: "#e8f2fb", muted: "#a9bfd3", accent: "#7cc0ff", danger: "#ff9c94", success: "#7fd6a0", border: "#22405c" },
      },
      logo: f.id,
    };
    const b = bundle({ name: "brand-theme", scopes: [] });
    const m = { ...JSON.parse(b["manifest.json"]), theme };
    await install({ ...b, "manifest.json": JSON.stringify(m) });
    assert.match((await A.get(`/files/${f.id}/info`, owner)).body.uses.inUse, /theme of plugin brand-theme/);
    const r = await A.post(`/files/${f.id}/delete`, {}, owner);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "file.in_use");
  });
});

// ---------------------------------------------------------------------------
// The shell
// ---------------------------------------------------------------------------

const IMG = "11111111-1111-4111-8111-111111111111";
const GONE = "22222222-2222-4222-8222-222222222222";
const NEW = "33333333-3333-4333-8333-333333333333";
const OWNER = { id: "u1", role: "owner", email: "o@example.com", name: "Owner" } as never;
const STAFF = { id: "u2", role: "staff", email: "s@example.com", name: "Staff" } as never;
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const KIND: KindInfo = {
  name: "gallery.post",
  title: "Post",
  plural: "Posts",
  owner: "gallery",
  fields: POST_KIND.fields as KindInfo["fields"],
  list: { columns: [], actions: [], view: "cards", cover: "photo", meta: ["status", "when", "venue"], people: "people" },
};
const thing = (id: string, data: Record<string, unknown>): ThingInfo => ({ id, kind: KIND.name, owner: "core", name: { kind: "untrusted_text", text: id }, data, revision: 1, updatedAt: "2026-12-12T00:00:00Z", updatedBy: null });
const REFS: ThingRefs = {
  files: { [IMG]: { id: IMG, name: "hero.png", contentType: "image/png", size: 2048 } },
  things: { v1: { kind: "untrusted_text", text: "Main Hall" } },
  contacts: { c1: { name: { kind: "untrusted_text", text: "Ann Lee" } }, c2: { name: { kind: "untrusted_text", text: "Bo Ray" } }, c3: { name: null } },
};
const file = (id: string, name: string, contentType = "image/png"): MediaFile => ({ id, name, contentType, size: 1000, previewUrl: `/api/files/${id}`, publicPath: `/_os/m/${id}/${name}`, source: "upload", plugin: null, sourceUrl: null, addedBy: "u1", addedAt: "2026-12-12T00:00:00Z", public: false });

function fakeClient(over: Partial<Record<keyof KernelClient, unknown>> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const log = (name: string, value: (...a: any[]) => unknown) => (...args: unknown[]) => (calls.push({ name, args }), Promise.resolve(value(...args)));
  const client = {
    listKinds: log("listKinds", () => [KIND, { ...KIND, name: "gallery.board", list: { ...KIND.list, view: "board", status: "status" } }]),
    listThings: log("listThings", () => ({
      things: [thing("a", { photo: IMG, status: "live", when: "2026-12-24", venue: "v1", people: ["c1", "c2", "c3", "c4", "c5"] }), thing("b", { photo: GONE, venue: "v9" }), thing("c", {})],
      next: null,
      refs: REFS,
    })),
    getThing: log("getThing", (_k: string, id: string) => ({ thing: thing(id, { photo: IMG, status: "draft" }), links: [], linkedFrom: [], refs: REFS })),
    saveThing: log("saveThing", (_k: string, input: any) => ({ thing: thing(input.id ?? "new", input.data), links: [], linkedFrom: [] })),
    listActivity: log("listActivity", () => ({ activity: [] })),
    listSenders: log("listSenders", () => []),
    listFiles: log("listFiles", (o: any) => ({ files: [file(IMG, "hero.png"), file(NEW, "other.png"), ...(o?.type === "image" ? [] : [file("44444444-4444-4444-8444-444444444444", "menu.pdf", "application/pdf")])].filter((f) => !o?.text || f.name.includes(o.text)), next: null })),
    fileInfo: log("fileInfo", (id: string) => ({ file: file(id, "hero.png"), uses: { pages: [], things: [], inUse: null } })),
    deleteFile: log("deleteFile", () => undefined),
    uploadFile: log("uploadFile", (_b: Blob, name: string) => file(NEW, name)),
    ...over,
  } as unknown as KernelClient;
  return { client, calls };
}

describe("the shell: covers, meta chips and people on cards", () => {
  test("cards show the cover at the plain same-origin address, a placeholder when there is none or it is gone, chips and an avatar stack", async () => {
    const { client } = fakeClient();
    const view = new StoreView({ client, onChange() {}, navigate() {}, iconOf: () => "mega" });
    const page = await view.list(OWNER, KIND.name);
    const a = byId(page, "row-a");
    const imgs = findAll(a, (e) => e.tag === "img");
    assert.deepEqual(imgs.map((e) => [e.attrs.src, e.attrs.class]), [[`/api/files/${IMG}`, "cover-img"]], "a plain /api/files URL: the shell is same-origin with the session, not a sealed frame");
    assert.ok(!imgs[0].attrs.src.includes("sig="));
    assert.equal(textContent(byId(a, "meta-a")), "Status: liveWhen: 2026-12-24Venue: Main Hall");
    const people = byId(a, "people-a");
    assert.equal(people.attrs["aria-label"], "Guests: Ann Lee, Bo Ray, a contact and 2 more");
    assert.deepEqual(findAll(people, (e) => e.attrs.class?.startsWith("avatar")).map(textContent), ["AL", "BR", "?", "+2"]);
    // b: its image was deleted; its venue link points at nothing.
    const b = byId(page, "row-b");
    assert.equal(findAll(b, (e) => e.tag === "img").length, 0);
    assert.equal(findAll(b, (e) => e.attrs.class === "cover-empty")[0].attrs["aria-label"], "The image is gone");
    assert.ok(findAll(b, (e) => e.attrs.class === "ic ic-mega").length === 1, "the kind's area icon");
    assert.equal(textContent(byId(b, "meta-b")), "Venue: (gone)");
    // c: nothing set.
    const c = byId(page, "row-c");
    assert.equal(findAll(c, (e) => e.attrs.class === "cover-empty")[0].attrs["aria-label"], "No image");
    assert.equal(findAll(c, (e) => e.attrs.id === "meta-c" || e.attrs.id === "people-c").length, 0);
  });

  test("a board's cards take a smaller cover, and a number people field is a count", async () => {
    const counted: KindInfo = { ...KIND, name: "gallery.board", fields: KIND.fields.map((f) => (f.name === "people" ? { ...f, type: "number" } : f)), list: { ...KIND.list!, view: "board", status: "status", people: "people" } };
    const { client } = fakeClient({
      listKinds: async () => [counted],
      listThings: async () => ({ things: [thing("d", { photo: IMG, status: "live", people: 12 })], next: null, refs: REFS }),
    });
    const page = await new StoreView({ client, onChange() {}, navigate() {} }).list(OWNER, counted.name);
    assert.ok(byId(page, "store-board"));
    assert.equal(findAll(byId(page, "row-d"), (e) => e.attrs.class === "card-cover small").length, 1);
    assert.equal(textContent(byId(page, "people-d")), "Guests: 12");
  });
});

describe("the shell: an image field is picked, uploaded and shown", () => {
  test("the detail shows the image; the picker lists images by name and picking changes only the field", async () => {
    const { client, calls } = fakeClient();
    const replaced: VNode[] = [];
    const focused: string[] = [];
    const view = new StoreView({ client, onChange() {}, navigate() {}, replace: (n) => void replaced.push(n), focus: (id) => void focused.push(id) });
    const page = await view.edit(OWNER, KIND.name, "a");
    const field = byId(page, "image-photo");
    assert.equal(findAll(field, (e) => e.tag === "input" && e.attrs.type === "hidden")[0].attrs.value, IMG);
    assert.equal(findAll(field, (e) => e.tag === "img")[0].attrs.src, `/api/files/${IMG}`);
    assert.match(textContent(field), /hero\.png/);
    assert.ok(findAll(field, (e) => e.tag === "input" && e.attrs.type === "file" && e.attrs.name === "up:photo").length === 1, "an upload input");

    await view.images.openPicker("photo");
    assert.deepEqual(calls.filter((c) => c.name === "listFiles").map((c) => c.args[0]), [{ type: "image" }], "images only");
    const opened = replaced.at(-1)!;
    assert.equal((opened as VElement).attrs.id, "image-photo", "only the field is replaced");
    assert.ok(byId(opened, `pick-photo-${NEW}`));
    await view.images.search("photo", "other");
    assert.deepEqual(calls.filter((c) => c.name === "listFiles").at(-1)!.args[0], { type: "image", text: "other" });
    view.images.pick("photo", NEW);
    const picked = replaced.at(-1)!;
    assert.equal(findAll(picked, (e) => e.tag === "input" && e.attrs.type === "hidden")[0].attrs.value, NEW);
    assert.equal(findAll(picked, (e) => e.tag === "img")[0].attrs.src, `/api/files/${NEW}`);
    assert.equal(focused.at(-1), "image-clear-photo", "focus goes to Remove, which is in the new field");
    assert.ok(byId(picked, "image-clear-photo"));
    // Remove clears it, and focus goes to the picker.
    view.images.pick("photo", null);
    const removed = replaced.at(-1)!;
    assert.equal(findAll(removed, (e) => e.tag === "input" && e.attrs.type === "hidden")[0].attrs.value, "");
    assert.equal(focused.at(-1), "pick-sum-photo");
    assert.ok(byId(removed, "pick-sum-photo"));
  });

  test("the picker pages with Show more", async () => {
    const MORE = "55555555-5555-4555-8555-555555555555";
    const { client, calls } = fakeClient({
      listFiles: async (o: any) => (calls.push({ name: "listFiles", args: [o] }), o?.after ? { files: [file(MORE, "more.png")], next: null } : { files: [file(IMG, "hero.png")], next: "c1" }),
    });
    const replaced: VNode[] = [];
    const view = new StoreView({ client, onChange() {}, navigate() {}, replace: (n) => void replaced.push(n) });
    await view.edit(OWNER, KIND.name, "a");
    await view.images.openPicker("photo");
    assert.ok(byId(replaced.at(-1)!, "pick-more-photo"));
    await view.images.more("photo");
    assert.deepEqual(calls.filter((c) => c.name === "listFiles").at(-1)!.args[0], { type: "image", after: "c1" });
    const last = replaced.at(-1)!;
    assert.ok(byId(last, `pick-photo-${IMG}`) && byId(last, `pick-photo-${MORE}`), "the next page is added under the first");
    assert.equal(findAll(last, (e) => e.attrs.id === "pick-more-photo").length, 0, "no more pages");
  });

  test("Save uploads a chosen image first and saves its id", async () => {
    const { client, calls } = fakeClient();
    const view = new StoreView({ client, onChange() {}, navigate() {} });
    await view.edit(OWNER, KIND.name, "a");
    const blob = new Blob([new Uint8Array(PNG)], { type: "image/png" });
    await view.save(KIND, { id: "a", revision: 1 }, { name: "a", "f:photo": IMG, "f:status": "live" }, { "up:photo": blob });
    const order = calls.map((c) => c.name).filter((n) => n === "uploadFile" || n === "saveThing");
    assert.deepEqual(order, ["uploadFile", "saveThing"]);
    assert.equal((calls.find((c) => c.name === "saveThing")!.args[1] as any).data.photo, NEW);
  });

  test("negative: Staff sees the image with no picker, upload or Remove", async () => {
    const { client } = fakeClient();
    const page = await new StoreView({ client, onChange() {}, navigate() {} }).edit(STAFF, KIND.name, "a");
    const field = byId(page, "image-photo");
    assert.equal(findAll(field, (e) => e.tag === "img").length, 1);
    assert.equal(findAll(field, (e) => e.tag === "details" || e.attrs.type === "file" || e.tag === "button").length, 0);
  });
});

describe("the shell: the Media screen", () => {
  test("#/media and #/media/<id> are routes, and the menu has Media after Contacts", () => {
    assert.deepEqual(parseHash("#/media"), { kind: "media" });
    assert.deepEqual(parseHash(`#/media/${IMG}`), { kind: "media", id: IMG });
    assert.equal(parseHash("#/media/not-an-id").kind, "not-found");
    const nav = sidebar(OWNER, { kinds: [], pages: [], cards: [] } as never, "#/media", { business: null, waiting: null, running: null, session: null } as never);
    const links = findAll(nav, (e) => e.tag === "a" && e.attrs.class === "ni").map((e) => e.attrs.href);
    assert.ok(links.indexOf("#/media") > links.indexOf("#/contacts"));
    assert.equal(findAll(nav, (e) => e.attrs.href === "#/media")[0].attrs["aria-current"], "page");
  });

  test("lists with type and text filters, uploads, and shows a file's details", async () => {
    const { client, calls } = fakeClient();
    const navigated: string[] = [];
    const replaced: VNode[] = [];
    const view = new MediaView({ client, onChange() {}, navigate: (h) => void navigated.push(h), replace: (n) => void replaced.push(n) });
    const page = await view.render(OWNER);
    assert.deepEqual(findAll(byId(page, "media-grid"), (e) => e.tag === "a").map((e) => e.attrs.href), [`#/media/${IMG}`, `#/media/${NEW}`, "#/media/44444444-4444-4444-8444-444444444444"]);
    assert.equal(findAll(byId(page, "media-grid"), (e) => e.tag === "img").length, 2, "a thumbnail for each image, an icon for the PDF");
    assert.ok(byId(page, "media-upload"));
    view.setType("image");
    await view.search("other");
    assert.deepEqual(calls.filter((c) => c.name === "listFiles").at(-1)!.args[0], { type: "image", text: "other", limit: 100 });
    assert.equal((replaced.at(-1) as VElement).attrs.id, "media-grid");
    await view.upload({ file: new Blob([new Uint8Array(PNG)], { type: "image/png" }) });
    assert.deepEqual(navigated, [`#/media/${NEW}`]);

    const details = byId(await view.render(OWNER, IMG), "media-details");
    const text = textContent(details);
    for (const s of ["hero.png", "1000 bytes", "PNG image", "Uploaded", "Not used anywhere."]) assert.ok(text.includes(s), `${s} in ${text}`);
    assert.ok(byId(details, "media-delete"));
  });

  test("a file in use shows where and why it cannot be deleted; an unused one is deleted", async () => {
    const { client, calls } = fakeClient({
      fileInfo: async (id: string) => ({
        file: { ...file(id, "hero.png"), public: true },
        uses: { pages: [{ path: "/spring", title: { kind: "untrusted_text", text: "Spring" }, plugin: "pages" }], things: [{ id: "t1", kind: "gallery.promo", owner: "gallery", name: { kind: "untrusted_text", text: "Winter" }, approval: "active" }], inUse: "the published page /spring uses it; take the page down first" },
      }),
    });
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    const details = byId(await view.render(OWNER, IMG), "media-details");
    assert.equal(textContent(byId(details, "media-uses")), "The published page /spring (Spring)Winter (approved to send)");
    assert.equal(findAll(details, (e) => e.attrs.href === "#/store/gallery.promo/t1").length, 1);
    assert.match(textContent(byId(details, "media-in-use")), /cannot be deleted now: the published page \/spring/);
    assert.equal(findAll(details, (e) => e.attrs.id === "media-delete").length, 0);

    const free = fakeClient();
    const navigated: string[] = [];
    const v2 = new MediaView({ client: free.client, onChange() {}, navigate: (h) => void navigated.push(h) });
    await v2.remove(IMG);
    assert.deepEqual([free.calls.at(-1)!.name, navigated], ["deleteFile", ["#/media"]]);
    void calls;
  });

  test("Delete asks in the page first: Keep it goes back, Delete it deletes", async () => {
    const { client, calls } = fakeClient();
    let redraws = 0;
    const view = new MediaView({ client, onChange: () => void redraws++, navigate() {} });
    const first = byId(await view.render(OWNER, IMG), "media-details");
    byId(first, "media-delete");
    assert.equal(findAll(first, (e) => e.attrs.id === "media-confirm").length, 0);
    view.confirmDelete(IMG);
    assert.equal(redraws, 1);
    const asking = byId(await view.render(OWNER, IMG), "media-details");
    assert.match(textContent(byId(asking, "media-confirm")), /Delete hero\.png for good\?/);
    assert.equal(findAll(asking, (e) => e.attrs.id === "media-delete").length, 0);
    assert.ok(!calls.some((c) => c.name === "deleteFile"), "nothing is deleted yet");
    view.confirmDelete(null);
    assert.equal(findAll(await view.render(OWNER, IMG), (e) => e.attrs.id === "media-confirm").length, 0, "Keep it");
    view.confirmDelete(IMG);
    assert.equal(findAll(await view.render(OWNER, NEW), (e) => e.attrs.id === "media-confirm").length, 0, "another file does not ask");
  });

  test("a search keeps the open file marked; the grid pages with Show more", async () => {
    const MORE = "55555555-5555-4555-8555-555555555555";
    const { client, calls } = fakeClient({
      listFiles: async (o: any) => (calls.push({ name: "listFiles", args: [o] }), o?.after ? { files: [file(MORE, "hero-2.png")], next: null } : { files: [file(IMG, "hero.png")], next: "c1" }),
    });
    const replaced: VNode[] = [];
    const view = new MediaView({ client, onChange() {}, navigate() {}, replace: (n) => void replaced.push(n) });
    await view.render(OWNER, IMG);
    await view.search("hero");
    const grid = replaced.at(-1)!;
    assert.equal(byId(grid, `media-${IMG}`).attrs["aria-current"], "true", "still marked after a search");
    assert.ok(byId(grid, "media-more"));
    await view.more();
    assert.deepEqual(calls.filter((c) => c.name === "listFiles").at(-1)!.args[0], { text: "hero", after: "c1", limit: 100 });
    const more = replaced.at(-1)!;
    assert.equal((more as VElement).attrs.id, "media-grid");
    assert.ok(byId(more, `media-${IMG}`) && byId(more, `media-${MORE}`));
    assert.equal(findAll(more, (e) => e.attrs.id === "media-more").length, 0);
  });

  test("an action's image input picks in its dialog, with ids of its own and no upload, and sends the id", async () => {
    const runs: unknown[] = [];
    const { client } = fakeClient({ runAction: async (_p: string, _a: string, input: unknown) => (runs.push(input), { ok: true }) });
    const replaced: VNode[] = [];
    const focused: string[] = [];
    const view = new StoreView({ client, onChange() {}, navigate() {}, replace: (n) => void replaced.push(n), focus: (id) => void focused.push(id) });
    const action = { name: "feature", title: "Feature", input: [{ name: "picture", title: "Picture", type: "image" as const, required: true }] };
    view.openDialog(KIND, action, "a", "row");
    const dialog = view.dialogNode()!;
    const field = byId(dialog, "dlg-image-picture");
    assert.equal(findAll(field, (e) => e.attrs.type === "file").length, 0, "no upload in a dialog");
    await view.dialogImages.openPicker("picture");
    view.dialogImages.pick("picture", NEW);
    assert.equal(focused.at(-1), "dlg-image-clear-picture");
    const now = byId(view.dialogNode()!, "dlg-image-picture");
    assert.equal(findAll(now, (e) => e.tag === "input" && e.attrs.type === "hidden")[0].attrs.value, NEW);
    assert.equal(replaced.length, 0, "the page behind is not touched");
    await view.submitDialog({ "f:picture": NEW });
    assert.deepEqual(runs, [{ id: "a", picture: NEW }]);
  });

  test("a refusal from the kernel is shown; Staff gets no Upload and no Delete", async () => {
    const { client } = fakeClient({ deleteFile: async () => Promise.reject(Object.assign(new Error("This file cannot be deleted: in use."), { status: 409 })) });
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    await view.remove(IMG);
    assert.match(textContent(byId(await view.render(OWNER), "media-status")), /cannot be deleted/);
    const staffPage = await new MediaView({ client: fakeClient().client, onChange() {}, navigate() {} }).render(STAFF, IMG);
    assert.equal(findAll(staffPage, (e) => e.attrs.id === "media-upload" || e.attrs.id === "media-delete").length, 0);
  });

  // Issue #297: a file an editor saved while a page and an email use it.
  // Issue #351: restored from a backup that left the files out.
  test("a file whose contents were not in the backup shows as missing in the list and its details, with no broken image", async () => {
    const { client } = fakeClient({
      listFiles: async () => ({ files: [{ ...file(IMG, "hero.png"), missing: true }, file(NEW, "other.png")], next: null }),
      fileInfo: async (id: string) => ({ file: { ...file(id, "hero.png"), missing: true }, uses: { pages: [], things: [], inUse: null, versions: [{ version: 1, name: "hero.png", contentType: "image/png", size: 1000, addedBy: "u1", plugin: null, addedAt: "2026-12-12T00:00:00Z", current: true, public: false, previewUrl: `/api/files/${IMG}?v=1`, publicPath: `/_os/m/${IMG}/v1/hero.png`, missing: true }] } }),
    });
    const page = await new MediaView({ client, onChange() {}, navigate() {} }).render(OWNER, IMG);
    assert.equal(textContent(byId(page, `media-missing-${IMG}`)), "Missing: not in the backup");
    assert.equal(findAll(page, (e) => e.attrs.id === `media-missing-${NEW}`).length, 0);
    assert.equal(findAll(byId(page, `media-${IMG}`), (e) => e.tag === "img").length, 0, "no image that cannot load");
    const details = byId(page, "media-details");
    assert.match(textContent(byId(details, "media-details-missing")), /not in the backup it was restored from/);
    assert.equal(findAll(details, (e) => e.tag === "img").length, 0);
  });

  test("versions: each listed, the older uses named, and Use the new version for an Owner or a Marketer only", async () => {
    const v = (version: number, current: boolean, pub: boolean) => ({ version, name: "hero.png", contentType: "image/png", size: 1000, addedBy: "u1", plugin: version > 1 ? "pix" : null, addedAt: "2026-12-12T00:00:00Z", current, public: pub, previewUrl: `/api/files/${IMG}?v=${version}`, publicPath: `/_os/m/${IMG}/v${version}/hero.png` });
    const info = async (id: string) => ({
      file: { ...file(id, "hero.png"), version: 2 },
      uses: {
        pages: [],
        things: [],
        inUse: null,
        versions: [v(2, true, false), v(1, false, true)],
        older: { pages: [{ path: "/spring", title: "Spring", plugin: "pages", version: 1 }], items: [{ approvalId: "a1", itemId: "t1", kind: "gallery.promo", name: { kind: "untrusted_text", text: "Winter" }, state: "active", version: 1 }], waitingPages: [] },
      },
    });
    const { client, calls } = fakeClient({ fileInfo: info, useLatestVersion: async () => (calls.push({ name: "useLatestVersion", args: [] }), { asked: [{ what: "the page /spring", approvalId: "p1" }, { what: "Winter", approvalId: "a2" }], refused: [] }) });
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    const details = byId(await view.render(OWNER, IMG), "media-details");
    assert.match(textContent(byId(details, "media-version-2")), /Version 2 \(shown in Media\)/);
    assert.match(textContent(byId(details, "media-version-1")), new RegExp(`Version 1, public at /_os/m/${IMG}/v1/hero.png`));
    assert.equal(findAll(byId(details, "media-version-1"), (e) => e.tag === "a")[0].attrs.href, `/api/files/${IMG}?v=1`);
    assert.match(textContent(byId(details, "media-older-uses")), /The published page \/spring shows version 1.*Winter was approved with version 1/);
    assert.equal(textContent(byId(details, "media-use-latest")), "Use the new version in 2 places");
    await view.useLatest(IMG);
    assert.ok(calls.some((c) => c.name === "useLatestVersion"));
    const staff = await new MediaView({ client, onChange() {}, navigate() {} }).render(STAFF, IMG);
    assert.equal(findAll(staff, (e) => e.attrs.id === "media-use-latest").length, 0);
    assert.ok(findAll(staff, (e) => e.attrs.id === "media-versions").length, "Staff still sees the versions");
  });
});

describe("the new screen parts use theme variables and pass AA in light and dark", () => {
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf("/* Issue #288")).replace(/\/\*[\s\S]*?\*\//g, "");

  test("no colour of their own: no hex, rgb() or hsl() in the new rules", () => {
    assert.ok(block.length > 500);
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    for (const v of ["--os-canvas", "--os-radius-small", "--fill", "--muted"]) assert.ok(block.includes(v), v);
  });

  test("each text pair the new parts use reaches 4.5:1 with the app's own values in both modes", () => {
    const vars = (sel: string) => {
      const at = css.indexOf(sel);
      const body = css.slice(at, css.indexOf("}", at));
      return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
    };
    const light = vars(":root {");
    const dark = { ...light, ...vars(':root[data-mode="dark"] {') };
    // [text, background]: the placeholder's icon and the count (muted on the
    // canvas, which is the surface), a chip and +N (text on fill), and the
    // four avatar tones.
    const pairs: [string, string][] = [
      ["--os-muted", "--os-surface"],
      ["--os-text", "--fill"],
      ["--os-on-accent", "--os-accent"],
      ["--os-accent", "--accent-soft"],
      ["--os-success", "--ok-bg"],
    ];
    for (const [mode, v] of [["light", light], ["dark", dark]] as const)
      for (const [fg, bg] of pairs) {
        assert.ok(v[fg] && v[bg], `${mode} ${fg} ${bg}`);
        assert.ok(contrast(v[fg], v[bg]) >= 4.5, `${mode} ${fg} on ${bg}: ${contrast(v[fg], v[bg]).toFixed(2)}`);
      }
  });
});
