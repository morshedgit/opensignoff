// Issue #297 (docs/kernel.md sections 25 and 29, docs/contract.md 6b):
// editors, media.write and file versions. A test plugin has a file editor
// ("Open with Crop") and a contact editor ("Open with Dedupe") in #296
// frames. A save of a file nothing uses replaces it in place; a save of a
// file a live page or an approved email uses makes a new version, and the
// page and the email keep the version they were approved with until a
// person asks for a new sign-off ("Use the new version"). Old versions go
// once nothing pins them. A contact merge goes through the core route the
// app's own dialog calls.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { bundleView } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import type { ExperienceInfo } from "../src/shell/client.ts";
import { ExperienceHost, mergeDialog, type FrameElement } from "../src/shell/experience.ts";
import { findAll, textContent, type VElement } from "../src/shell/vdom.ts";
import type { Contact } from "../contract/v0/types.ts";
import { channelRefusal, fileSaveRefusal, parseChannelCall } from "../worker/kernel/experience.ts";
import { decodeCharRefs, hiddenFileRefProblem, stampFiles, versionTypeProblem } from "../worker/kernel/media.ts";
import { publicTarget } from "../worker/kernel/public-site.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, setBusiness, type Session } from "./kit.ts";

const PNG_A = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000141", "hex");
const PNG_B = Buffer.from("89504e470d0a1a0a0000000d49484452000000020000000242", "hex");
const PNG_C = Buffer.from("89504e470d0a1a0a0000000d49484452000000030000000343", "hex");
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex");
const PDF = Buffer.from("%PDF-1.4\n%test\n");

const EDIT = "pix-editor";
const VIEW = "pix-viewer";
const MAIL = "pix-mail";

function editorBundle(name: string, o: { scopes?: string[]; experiences?: unknown[] } = {}): Bundle {
  const b = bundle({ name, scopes: o.scopes ?? ["media.write", "crm.contacts.write"] });
  const m = JSON.parse(b["manifest.json"]);
  m.experiences = o.experiences ?? [
    { id: "crop", title: "Crop", description: "Crops and resizes an image.", mount: "file.editor" },
    { id: "dedupe", title: "Dedupe", description: "Finds and merges duplicates.", mount: "contact.editor" },
  ];
  b["manifest.json"] = JSON.stringify(m);
  for (const e of m.experiences as { id: string }[]) b[`experiences/${e.id}.js`] = "opensignoff.ready();";
  return b;
}

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  marketer = await A.addUser(owner, "marketer", "m@example.test");
  staff = await A.addUser(owner, "staff", "s@example.test");
  await install(editorBundle(EDIT));
  await install(editorBundle(VIEW, { scopes: ["media.read", "crm.contacts.read"], experiences: [{ id: "crop", title: "Peek", mount: "file.panel" }, { id: "dedupe", title: "Card", mount: "contact.panel" }] }));
  await install(bundle({ name: MAIL, scopes: ["gate.send", "gate.publish", "crm.contacts.write", "media.read"], mail: true }));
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
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.ok, true, JSON.stringify(res.body.result));
  return res.body.result.value;
}
const mailCall = (binding: string, method: string, args: unknown[]) => stubOk(MAIL, binding, method, args);
async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function approve(id: string, who = owner) {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, who);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.approval.state, "approved");
  return r.body.approval;
}
async function uploaded(bytes: Buffer, name: string) {
  const r = await A.upload(owner, bytes, name);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.file as { id: string; name: string; version: number; publicPath: string };
}
// An editor's save, as the app sends it: the bytes as the body.
async function save(who: Session, plugin: string, experience: string, fileId: string, bytes: Buffer, type = "") {
  const headers: Record<string, string> = { "content-type": "application/octet-stream", origin: k.url.origin, cookie: who.cookie };
  if (type) headers["x-file-type"] = type;
  const res = await fetch(`${k.url.origin}/api/plugins/${plugin}/experiences/${experience}/files/${fileId}`, { method: "POST", headers, body: new Blob([new Uint8Array(bytes)]) });
  return { status: res.status, body: (await res.json()) as any };
}
async function bytesOf(path: string, who: Session = owner) {
  const r = await fetch(`${k.url.origin}/api${path}`, { headers: { cookie: who.cookie } });
  return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) };
}
async function pub(path: string) {
  const e = (await k.post("/test/public-loopback", { path })).body as { status: number; headers: [string, string][]; body: string };
  return { status: e.status, bytes: Buffer.from(e.body, "base64") };
}
async function info(id: string) {
  const r = await A.get(`/files/${id}/info`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const log = async (plugin: string) => (await A.get(`/plugins/${plugin}/log`, owner)).body;

describe("the contract", () => {
  test("an editor needs the write scope of what it edits; the bundle with them validates", () => {
    assert.deepEqual(validateBundle(editorBundle("ok-editor")).errors, []);
    const noWrite = validateBundle(editorBundle("no-write", { scopes: ["media.read", "crm.contacts.read"] }));
    assert.deepEqual(
      noWrite.errors.filter((e) => e.code === "manifest.scope-missing").map((e) => e.path),
      ["/experiences/0/mount", "/experiences/1/mount"],
    );
  });
  test("the channel has no merge and no write from the frame's own ids; a write names the app's target", () => {
    assert.equal(typeof parseChannelCall({ op: "CRM.updateContact", args: [] }), "string");
    assert.equal(typeof parseChannelCall({ write: "merge", target: "x" }), "string");
    assert.equal(typeof parseChannelCall({ write: "CRM.updateContact" }), "string");
    assert.deepEqual(parseChannelCall({ write: "CRM.updateContact", target: "c-1", input: { name: "A" } }), { kind: "write", op: "CRM.updateContact", target: "c-1", input: { name: "A" } });
  });
  test("the server refuses an editor whose plugin does not hold the write scope, whatever the manifest's mount says", () => {
    // The validator stops such a bundle installing; the kernel checks again.
    const m = JSON.parse(editorBundle("no-scope", { scopes: ["media.read", "crm.contacts.read"] })["manifest.json"]);
    assert.equal(fileSaveRefusal(m, "crop", "owner")?.code, "experience.scope");
    assert.match(fileSaveRefusal(m, "crop", "owner")!.message, /does not hold media.write/);
    const update = { kind: "write" as const, op: "CRM.updateContact", target: "c-1", input: { name: "A" } };
    assert.equal(channelRefusal(m, "dedupe", update, "owner")?.code, "experience.scope");
    const ok = JSON.parse(editorBundle("with-scope")["manifest.json"]);
    assert.equal(fileSaveRefusal(ok, "crop", "marketer"), null);
    assert.equal(fileSaveRefusal(ok, "crop", "staff")?.code, "experience.role");
    assert.equal(fileSaveRefusal(ok, "dedupe", "owner")?.code, "experience.write");
    assert.equal(channelRefusal(ok, "dedupe", update, "staff"), null, "any role edits a contact, as in the app");
    assert.equal(channelRefusal(ok, "crop", update, "owner")?.code, "experience.write");
  });
  test("a file address hidden with character references or a relative path is caught", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    assert.equal(hiddenFileRefProblem([`<img src="/_os/m/${id}/v1/a.png">`, `see https://example.com/_os/m/${id}/a.png`]), null);
    for (const t of [`<img src="&#47;_os&#47;m&#47;${id}/a.png">`, `<img src="&sol;&lowbar;os/m/${id}/a.png">`, `<img src="_os/m/${id}/a.png">`, `<img src="../_os/m/${id}/a.png">`, `<img src="&amp;#47;_os/m/${id}">`, `<img src="/&#x5f;os/m/${id}">`]) {
      assert.match(hiddenFileRefProblem([t]) ?? "", /write each one plainly/, t);
    }
    assert.equal(decodeCharRefs("&#47;&#x2F;&sol;&lowbar;&#0;"), "///_&#0;");
  });
  test("a raster image stays a raster image; other files keep their type", () => {
    assert.equal(versionTypeProblem("image/png", "image/jpeg"), null);
    assert.match(versionTypeProblem("image/png", "application/pdf")!, /image/);
    assert.match(versionTypeProblem("image/png", "image/svg+xml")!, /image/);
    assert.match(versionTypeProblem("application/pdf", "text/plain")!, /application\/pdf/);
  });
  test("public addresses carry the version; a text's addresses are set to the pinned one", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    assert.deepEqual(publicTarget(`/_os/m/${id}/v3/a.png`), { kind: "file", fileId: id, version: 3, name: "a.png" });
    assert.equal(publicTarget(`/_os/m/${id}/a.png`), null, "no address without a version");
    assert.equal(publicTarget(`/_os/m/${id}/v0/a.png`), null);
    const pins = [{ id, name: "b.png", version: 2 }];
    assert.equal(stampFiles(`<img src="https://example.com/_os/m/${id}/v7/a.png"> <a href="/_os/m/${id}">x</a>`, pins), `<img src="https://example.com/_os/m/${id}/v2/b.png"> <a href="/_os/m/${id}/v2/b.png">x</a>`);
    assert.equal(stampFiles(`/_os/m/${id}/v2.png`, pins), `/_os/m/${id}/v2/b.png`, "a name that starts with v is a name");
  });
});

describe("saving from a file editor", () => {
  test("a test image editor saves an unused file in place: one version, the old bytes gone", async () => {
    const f = await uploaded(PNG_A, "logo.png");
    assert.equal(f.version, 1);
    const r = await save(marketer, EDIT, "crop", f.id, PNG_B);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.file.version, 2);
    const i = await info(f.id);
    assert.deepEqual(i.uses.versions.map((v: { version: number }) => v.version), [2], "nothing used version 1, so it is gone");
    assert.ok((await bytesOf(`/files/${f.id}`)).bytes.equals(PNG_B));
    assert.equal((await bytesOf(`/files/${f.id}?v=1`)).status, 404);
    // A raster image may change format; its name follows the bytes.
    const j = await save(owner, EDIT, "crop", f.id, JPEG);
    assert.equal(j.status, 200, JSON.stringify(j.body));
    assert.equal(j.body.file.contentType, "image/jpeg");
    assert.equal(j.body.file.name, "logo.jpg");
    const lines = JSON.stringify(await log(EDIT));
    assert.match(lines, /saved version 2 of file/);
  });

  test("a signed image address sends no CORS header, and no kernel code sets one", async () => {
    const f = await uploaded(PNG_A, "cors.png");
    const r = await A.post(`/plugins/${EDIT}/experiences/crop/call`, { op: "MEDIA.get", args: [f.id] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.result.previewUrl, /[?&]sig=/);
    const signed = await fetch(`${k.url.origin}${r.body.result.previewUrl}`, { headers: { origin: "https://elsewhere.example.com" } });
    assert.equal(signed.status, 200);
    await signed.arrayBuffer();
    assert.deepEqual([...signed.headers.keys()].filter((h) => h.startsWith("access-control-")), []);
    assert.notEqual(signed.headers.get("cross-origin-resource-policy"), "cross-origin");
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []));
    // contract-text.ts embeds the contract, whose validator names refused
    // request headers; it sets nothing. The one setter is calls from outside
    // (issue #341), which answer only origins an Owner listed, on /_os/h/.
    // mcp-oauth.ts names them only to take the OAuth library's off (issue
    // #406, checked in scripts/mcp-oauth.test.ts).
    const setters = walk("worker").filter((p) => !p.endsWith("contract-text.ts") && /access-control-/i.test(readFileSync(p, "utf8")));
    assert.deepEqual(setters.map((p) => p.replace(/\\/g, "/")), ["worker/kernel/inbound.ts", "worker/kernel/mcp-oauth.ts"]);
  });

  test("a save over the workspace's size limit is refused like an upload", async () => {
    const f = await uploaded(PNG_A, "big.png");
    const now = (await A.get("/settings/files", owner)).body.settings;
    assert.equal((await A.post("/settings/files", { maxFileBytes: 1024 }, owner)).status, 200);
    try {
      const big = await save(owner, EDIT, "crop", f.id, Buffer.concat([PNG_B, Buffer.alloc(2048, 7)]));
      assert.equal(big.status, 413, JSON.stringify(big.body));
      assert.equal(big.body.error.code, "file.too_large");
    } finally {
      assert.equal((await A.post("/settings/files", { maxFileBytes: now.maxFileBytes }, owner)).status, 200);
    }
    assert.equal((await info(f.id)).file.version, 1);
  });

  test("only an Owner or a Marketer saves, only from a file editor of a plugin with media.write; each refusal is logged", async () => {
    const f = await uploaded(PNG_A, "staff.png");
    const s = await save(staff, EDIT, "crop", f.id, PNG_B);
    assert.equal(s.status, 403);
    assert.equal(s.body.error.code, "experience.role");
    // The viewer plugin has only media.read and a panel: no saving.
    const v = await save(owner, VIEW, "crop", f.id, PNG_B);
    assert.equal(v.status, 403);
    assert.equal(v.body.error.code, "experience.write");
    // The contact editor is not a file editor.
    assert.equal((await save(owner, EDIT, "dedupe", f.id, PNG_B)).body.error.code, "experience.write");
    // An image's new version must be an image, checked from the bytes.
    const pdf = await save(owner, EDIT, "crop", f.id, PDF, "image/png");
    assert.equal(pdf.status, 415, JSON.stringify(pdf.body));
    assert.equal(pdf.body.error.code, "file.type");
    // JSON is not a body for it, and another site cannot send one.
    const csrf = await fetch(`${k.url.origin}/api/plugins/${EDIT}/experiences/crop/files/${f.id}`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: "https://evil.example.com", cookie: owner.cookie }, body: new Uint8Array(PNG_B) });
    assert.equal(csrf.status, 403);
    assert.equal((await info(f.id)).file.version, 1, "nothing was saved");
    assert.ok((await bytesOf(`/files/${f.id}`)).bytes.equals(PNG_A));
    assert.match(JSON.stringify(await log(EDIT)), /refused: Only an Owner or a Marketer/);
    assert.match(JSON.stringify(await log(VIEW)), /refused: The experience crop is not a file editor/);
  });
});

describe("a file in use", () => {
  let f: { id: string; name: string; version: number; publicPath: string };
  let item: string;
  let itemApproval: string;
  let contact: string;

  test("saving a used file creates a version, while the approved page and email keep the old one", async () => {
    f = await uploaded(PNG_A, "hero.png");
    assert.equal(f.publicPath, `/_os/m/${f.id}/v1/hero.png`);
    // A page names the file without a version; the ask pins version 1 in
    // the document the card shows and the page serves.
    const t = await mailCall("GATE", "publish", [{ path: "/spring", title: "Spring", html: `<img src="/_os/m/${f.id}/hero.png" alt="x">` }]);
    const c = await card(t.approvalId);
    assert.deepEqual(c.payload.files.map((x: { id: string; version: number }) => [x.id, x.version]), [[f.id, 1]]);
    assert.match(c.payload.document, new RegExp(`/_os/m/${f.id}/v1/hero.png`));
    await approve(t.approvalId);
    contact = (await mailCall("CRM", "upsertContact", [{ email: "hero@example.com" }])).contact.id;
    const m = await askMail(mailCall, MAIL, { to: [contact], purpose: "transactional", subject: "Hello", html: `<img src="https://example.com${f.publicPath}">`, text: "Hi" });
    item = m.item;
    itemApproval = m.approvalId;
    await approve(itemApproval, marketer);
    const before = await pub(`/_os/m/${f.id}/v1/hero.png`);
    assert.equal(before.status, 200);
    assert.ok(before.bytes.equals(PNG_A));

    const r = await save(owner, EDIT, "crop", f.id, PNG_B);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.file.version, 2);
    assert.equal(r.body.file.public, false, "the new version is not public until a sign-off");
    const i = await info(f.id);
    assert.deepEqual(i.uses.versions.map((v: { version: number; current: boolean }) => [v.version, v.current]), [[2, true], [1, false]]);
    // The approved page's address is unchanged and serves the same bytes;
    // the new version is not public.
    const still = await pub(`/_os/m/${f.id}/v1/hero.png`);
    assert.equal(still.status, 200);
    assert.ok(still.bytes.equals(PNG_A));
    assert.equal((await pub(`/_os/m/${f.id}/v2/hero.png`)).status, 404);
    // The app's Media shows the latest; the card's ?v=1 still the approved.
    assert.ok((await bytesOf(`/files/${f.id}`)).bytes.equals(PNG_B));
    assert.ok((await bytesOf(`/files/${f.id}?v=1`)).bytes.equals(PNG_A));
    assert.deepEqual(i.uses.older.pages.map((p: { path: string; version: number }) => [p.path, p.version]), [["/spring", 1]]);
    assert.deepEqual(i.uses.older.items.map((x: { itemId: string; state: string; version: number }) => [x.itemId, x.state, x.version]), [[item, "active", 1]]);

    // An email sent under the approval names the approved version, whatever
    // version the plugin wrote (MEDIA.get now gives version 2's address).
    const now = await mailCall("MEDIA", "get", [f.id]);
    assert.equal(now.publicPath, `/_os/m/${f.id}/v2/hero.png`);
    const sent = await mailCall("GATE", "send", [{ under: item, to: contact, subject: "Hello", html: `<img src="https://example.com${now.publicPath}">`, text: `See https://example.com${now.publicPath}` }]);
    assert.equal(sent.status, "sent", JSON.stringify(sent));
    const out = ((await k.get(`/test/fake-core/log?plugin=${MAIL}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
    const last = out[out.length - 1];
    assert.ok(last.html.includes(`/_os/m/${f.id}/v1/hero.png`), last.html);
    assert.ok(!last.html.includes("/v2/"), last.html);
    assert.ok(String(last.text ?? last.message?.body ?? "").includes("/v1/hero.png") || JSON.stringify(last).includes("/v1/hero.png"));
  });

  test("a used version is never deleted: neither the guard nor the sweep removes it, nor the current one", async () => {
    assert.equal((await k.post(`/test/files/${f.id}/versions/1/remove`, {})).body.ok, false, "a live page and an active approval pin it");
    assert.equal((await k.post(`/test/files/${f.id}/versions/2/remove`, {})).body.ok, false, "the current version");
    await k.post("/test/files/sweep", {});
    assert.equal((await info(f.id)).uses.versions.length, 2);
    // Deleting the whole file is refused while it is used, as before.
    assert.equal((await A.post(`/files/${f.id}/delete`, {}, owner)).status, 409);
  });

  test("\"Use the new version\" asks for a new sign-off; nothing changes until the yes", async () => {
    assert.equal((await A.post(`/files/${f.id}/use-latest`, {}, staff)).status, 403, "Owner or Marketer");
    const r = await A.post(`/files/${f.id}/use-latest`, {}, marketer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.refused, []);
    assert.equal(r.body.asked.length, 2);
    // Still the old version everywhere until each is approved.
    assert.ok((await pub(`/_os/m/${f.id}/v1/hero.png`)).bytes.equals(PNG_A));
    assert.equal((await pub(`/_os/m/${f.id}/v2/hero.png`)).status, 404);
    const page = r.body.asked.find((a: { what: string }) => a.what === "the page /spring");
    const pc = await card(page.approvalId);
    assert.equal(pc.scope, "gate.publish");
    assert.deepEqual(pc.payload.files.map((x: { version: number }) => x.version), [2]);
    assert.match(pc.payload.document, new RegExp(`/_os/m/${f.id}/v2/hero.png`));
    // A Marketer cannot approve a page; an Owner can.
    const no = await A.post(`/approvals/${page.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(pc.payload) }, marketer);
    assert.notEqual(no.status, 200);
    await approve(page.approvalId);
    const v2 = await pub(`/_os/m/${f.id}/v2/hero.png`);
    assert.equal(v2.status, 200);
    assert.ok(v2.bytes.equals(PNG_B));
    const again = r.body.asked.find((a: { what: string }) => a.what !== "the page /spring");
    assert.deepEqual((await card(again.approvalId)).payload.files.map((x: { version: number }) => x.version), [2]);
    await approve(again.approvalId, marketer);
  });

  test("a version that was ever public is kept: sent emails keep their images", async () => {
    // The page now holds v2 and the item's v1 approval was replaced, but
    // an email already sent shows v1.
    await k.post("/test/files/sweep", {});
    assert.equal((await k.post(`/test/files/${f.id}/versions/1/remove`, {})).body.ok, false);
    const i = await info(f.id);
    assert.deepEqual(i.uses.versions.map((v: { version: number }) => v.version), [2, 1]);
    assert.deepEqual(i.uses.older.pages, []);
    const v1 = await pub(`/_os/m/${f.id}/v1/hero.png`);
    assert.equal(v1.status, 200);
    assert.ok(v1.bytes.equals(PNG_A));
    // Usage counts the versions kept, so the quota is not fooled.
    const usage = (await A.get("/settings/files", owner)).body.usage;
    assert.ok(usage.bytes >= PNG_A.length + PNG_B.length);
  });

  test("an old version never public goes once nothing points at it", async () => {
    const g = await uploaded(PNG_A, "draft.png");
    const t = await mailCall("GATE", "publish", [{ path: "/draft", title: "Draft", html: `<img src="${g.publicPath}" alt="x">` }]);
    assert.equal((await save(owner, EDIT, "crop", g.id, PNG_C)).status, 200);
    assert.deepEqual((await info(g.id)).uses.versions.map((v: { version: number }) => v.version), [2, 1], "the waiting page pins v1");
    assert.equal((await A.post(`/approvals/${t.approvalId}/decision`, { decision: "reject" }, owner)).status, 200);
    const swept = await k.post("/test/files/sweep", {});
    assert.ok(swept.body.removed >= 1, JSON.stringify(swept.body));
    assert.deepEqual((await info(g.id)).uses.versions.map((v: { version: number }) => v.version), [2]);
    assert.equal((await bytesOf(`/files/${g.id}?v=1`)).status, 404);
  });

  test("a page or a send with an entity-encoded file address is refused before a ticket exists", async () => {
    const g = await uploaded(PNG_A, "hidden.png");
    const res = await k.post(`/test/plugins/${MAIL}/actions/call`, { input: { o: { binding: "GATE", method: "publish", args: [{ path: "/hidden", title: "Hidden", html: `<img src="&#47;_os&#47;m&#47;${g.id}&#47;v1&#47;hidden.png" alt="x">` }] } } });
    assert.equal(res.body.result.ok, false, JSON.stringify(res.body));
    assert.match(res.body.result.error, /write each one plainly/);
    // Under an approved item: the email itself is refused too.
    const c = (await mailCall("CRM", "upsertContact", [{ email: "hidden@example.com" }])).contact.id;
    const m = await askMail(mailCall, MAIL, { to: [c], purpose: "transactional", subject: "Hi", html: "<p>Hi</p>", text: "Hi" });
    await approve(m.approvalId);
    const s = await k.post(`/test/plugins/${MAIL}/actions/call`, { input: { o: { binding: "GATE", method: "send", args: [{ under: m.item, to: c, subject: "Hi", html: `<img src="_os/m/${g.id}/v1/hidden.png">`, text: "Hi" }] } } });
    assert.equal(s.body.result.ok, false, JSON.stringify(s.body));
    assert.match(s.body.result.error, /write each one plainly/);
  });

  test("a version pinned only by a page waiting for sign-off is kept by the sweep", async () => {
    const g = await uploaded(PNG_A, "waiting.png");
    await mailCall("GATE", "publish", [{ path: "/waiting", title: "Waiting", html: `<img src="${g.publicPath}" alt="x">` }]);
    assert.equal((await save(owner, EDIT, "crop", g.id, PNG_C)).status, 200);
    await k.post("/test/files/sweep", {});
    const i = await info(g.id);
    assert.deepEqual(i.uses.versions.map((v: { version: number }) => v.version), [2, 1]);
    assert.deepEqual(i.uses.older.waitingPages.map((p: { path: string; version: number }) => [p.path, p.version]), [["/waiting", 1]]);
  });
});

describe("a theme's logo", () => {
  const theme = (name: string, logo: string): Bundle => ({
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name,
      displayName: `Theme ${name}`,
      version: "1.0.0",
      description: "A theme.",
      author: { name: "morshedgit" },
      scopes: [],
      actions: [],
      theme: {
        colors: {
          light: { background: "#f6fbff", surface: "#ffffff", text: "#0b1f33", muted: "#3d5368", accent: "#0b5cad", danger: "#a1191b", success: "#1b6b3a", border: "#c9d8e6" },
          dark: { background: "#07131f", surface: "#0e2133", text: "#e8f2fb", muted: "#a9bfd3", accent: "#7cc0ff", danger: "#ff9c94", success: "#7fd6a0", border: "#22405c" },
        },
        logo,
      },
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": "export default { actions: {} };",
  });

  test("an editor cannot change the logo an approved theme shows, nor one waiting for sign-off", async () => {
    const f = await uploaded(PNG_A, "logo-mark.png");
    await install(theme("pix-theme", f.id));
    const r = await save(owner, EDIT, "crop", f.id, PNG_B);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "file.in_use");
    assert.match(r.body.error.message, /the theme of plugin pix-theme uses it as its logo/);
    assert.equal((await info(f.id)).file.version, 1);
    assert.ok((await bytesOf(`/files/${f.id}`)).bytes.equals(PNG_A), "the logo the app shows is the approved one");
    assert.match(JSON.stringify(await log(EDIT)), /refused: the theme of plugin pix-theme uses it as its logo/);
    // A theme waiting for sign-off holds its logo too.
    const g = await uploaded(PNG_A, "logo-next.png");
    const pending = await k.post("/test/plugins/install", { bundle: theme("pix-theme-next", g.id) });
    assert.equal(pending.status, 202, JSON.stringify(pending.body));
    assert.equal((await save(owner, EDIT, "crop", g.id, PNG_B)).status, 409);
  });
});

describe("contact editors", () => {
  test("an edit goes through crm.contacts.write as the person and is logged on the timeline", async () => {
    const c = await A.post("/contacts", { name: "Ann", email: "ann.e@example.com" }, owner);
    const id = c.body.contact.id;
    const r = await A.post(`/plugins/${EDIT}/experiences/dedupe/call`, { write: "CRM.updateContact", target: id, input: { name: "Ann Example" } }, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.contact.name.text, "Ann Example");
    const tl = await A.get(`/contacts/${id}`, owner);
    assert.match(JSON.stringify(tl.body), /in the editor of plugin pix-editor/);
    // A plugin with only a contact panel (crm.contacts.read) cannot write.
    const v = await A.post(`/plugins/${VIEW}/experiences/dedupe/call`, { write: "CRM.updateContact", target: id, input: { name: "X" } }, owner);
    assert.equal(v.status, 403);
    // The file editor is not a contact editor.
    assert.equal((await A.post(`/plugins/${EDIT}/experiences/crop/call`, { write: "CRM.updateContact", target: id, input: { name: "X" } }, owner)).status, 403);
    // A field the editor may not set.
    assert.equal((await A.post(`/plugins/${EDIT}/experiences/dedupe/call`, { write: "CRM.updateContact", target: id, input: { notes: "x" } }, owner)).status, 400);
    // Each write and each refusal is in the plugin's log.
    const lines = JSON.stringify(await log(EDIT));
    assert.match(lines, /The experience dedupe called CRM.updateContact for a staff\./);
    assert.match(lines, /The experience crop called CRM.updateContact for a owner, refused: The experience crop is not an editor/);
  });

  test("a merge never sends to an address that was stopped: B@ unsubscribed, keep agreed later", async () => {
    const keep = (await A.post("/contacts", { name: "Cy", email: "cy@example.com" }, owner)).body.contact.id;
    const other = (await A.post("/contacts", { name: "Cy B", email: "cy.b@example.com" }, owner)).body.contact.id;
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    // A marketing email approved for B@ while it had consent.
    const m = await askMail(mailCall, MAIL, { to: [other], purpose: "marketing", subject: "Sale", html: "<p>Sale</p>", text: "Sale" });
    await approve(m.approvalId);
    // Then B@ unsubscribes, and later the kept contact agrees.
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "withdrawn" }, owner)).status, 200);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await A.post(`/contacts/${keep}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other }, owner)).status, 200);
    // B@'s place in the approved audience did not move to the kept contact.
    const status = await mailCall("GATE", "status", [m.item]);
    assert.deepEqual(status.unsent, []);
    const sent = await mailCall("GATE", "send", [{ under: m.item, to: keep, subject: "Sale", html: "<p>Sale</p>", text: "Sale" }]).catch((e: Error) => ({ refused: String(e) }));
    assert.ok(!("status" in sent) || sent.status !== "sent", JSON.stringify(sent));
    await k.post("/test/sends/run", {});
    const out = ((await k.get(`/test/fake-core/log?plugin=${MAIL}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
    assert.ok(!out.some((o) => o.to === "cy.b@example.com"), "nothing to B@");
    // The kept contact's own agreement stands: it still gets marketing at
    // its own address.
    assert.equal((await A.get(`/contacts/${keep}/consent`, owner)).body.consent.marketing.email.valid, true);
    const again = await askMail(mailCall, MAIL, { to: [keep], purpose: "marketing", subject: "Sale 2", html: "<p>Sale</p>", text: "Sale" });
    await approve(again.approvalId);
    const r = await mailCall("GATE", "send", [{ under: again.item, to: keep, subject: "Sale 2", html: "<p>Sale</p>", text: "Sale" }]);
    await k.post("/test/sends/run", {});
    const after = ((await k.get(`/test/fake-core/log?plugin=${MAIL}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
    assert.ok(after.some((o) => o.to === "cy@example.com" && o.approvalId === again.approvalId), JSON.stringify(r));
    assert.ok(!after.some((o) => o.to === "cy.b@example.com"));
  });

  test("a kept contact without an address that takes a withdrawn one gets no marketing", async () => {
    const keep = (await A.post("/contacts", { name: "Di", phone: "+15145550188" }, owner)).body.contact.id;
    const other = (await A.post("/contacts", { name: "Di B", email: "di.b@example.com" }, owner)).body.contact.id;
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "withdrawn" }, owner)).status, 200);
    // The kept contact agreed after the other withdrew: without the
    // merge-dated withdrawal, that agreement would open the withdrawn address.
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await k.post("/test/consent/seed", { contactId: keep })).status, 200);
    const merged = await A.post(`/contacts/${keep}/merge`, { other }, owner);
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.equal(merged.body.contact.email, "di.b@example.com");
    const c = (await A.get(`/contacts/${keep}/consent`, owner)).body;
    assert.equal(c.consent.marketing.email.valid, false);
    assert.notEqual(c.stops.email.withdrawal, null);
    const m = await askMail(mailCall, MAIL, { to: [keep], purpose: "marketing", subject: "Di sale", html: "<p>Sale</p>", text: "Sale" }).catch((e: Error) => ({ refused: String(e) }));
    if ("approvalId" in m) {
      await approve(m.approvalId);
      await mailCall("GATE", "send", [{ under: m.item, to: keep, subject: "Di sale", html: "<p>Sale</p>", text: "Sale" }]).catch(() => null);
    }
    await k.post("/test/sends/run", {});
    const out = ((await k.get(`/test/fake-core/log?plugin=${MAIL}`)).body.entries as { binding: string; args: any[] }[]).filter((e) => e.binding === "OUTBOUND").map((e) => e.args[0]);
    assert.ok(!out.some((o) => o.to === "di.b@example.com"), "nothing to the withdrawn address");
  });

  test("a contact merge goes through the core route the app's dialog calls, never through the channel", async () => {
    const keep = (await A.post("/contacts", { name: "Bo", email: "bo@example.com" }, owner)).body.contact.id;
    const other = (await A.post("/contacts", { name: "Bo Dup", phone: "+15145550123", email: "bo.dup@example.com" }, owner)).body.contact.id;
    // The duplicate's express consent is not carried over: a merge never
    // makes consent the person did not give for the kept contact.
    assert.equal((await A.post(`/contacts/${other}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
    const consentOf = async (id: string) => (await A.get(`/contacts/${id}/consent`, owner)).body;
    const before = await consentOf(keep);
    assert.equal((await A.post(`/plugins/${EDIT}/experiences/dedupe/call`, { write: "merge", target: keep, input: { other } }, owner)).status, 400);
    const asker = { plugin: EDIT, experience: "dedupe" };
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other, ...asker }, staff)).status, 403, "Owner or Marketer");
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other, plugin: VIEW, experience: "dedupe" }, owner)).status, 403, "not a contact editor");
    const r = await A.post(`/contacts/${keep}/merge`, { other, ...asker }, marketer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.contact.phone, "+15145550123", "an empty detail filled from the other");
    assert.equal(r.body.contact.email, "bo@example.com");
    assert.equal((await A.get(`/contacts/${other}`, owner)).status, 404);
    const kept = await A.get(`/contacts/${keep}`, owner);
    assert.match(JSON.stringify(kept.body), /merged another contact into this one, asked for by the editor of plugin pix-editor/);
    assert.match(JSON.stringify(await log(EDIT)), /asked for a contact merge, which a marketer confirmed/);
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other: keep }, owner)).status, 400);
    const after = await consentOf(keep);
    assert.deepEqual(after.consent, before.consent, "no consent made by the merge");
    assert.equal(after.stops.email.withdrawal, null);
    // A withdrawal is carried over: the person said stop.
    const old = (await A.post("/contacts", { name: "Bo Old", email: "bo.old@example.com" }, owner)).body.contact.id;
    assert.equal((await A.post(`/contacts/${old}/consent`, { channel: "email", basis: "withdrawn" }, owner)).status, 200);
    assert.equal((await A.post(`/contacts/${keep}/merge`, { other: old }, owner)).status, 200);
    assert.notEqual((await consentOf(keep)).stops.email.withdrawal, null, "the withdrawal moved to the kept contact");
  });
});

describe("a preview", () => {
  test("stays isolated: its frame cannot save, and its MEDIA sees no real file", async () => {
    const real = await uploaded(PNG_A, "real.png");
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "preview" }, owner);
    const mcp = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await mcp.callTool({ name: "preview_plugin", arguments: { bundle: editorBundle("pix-draft") } })) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(r.isError, true, r.content.map((c) => c.text).join(""));
      const previewId = JSON.parse(r.content.map((c) => c.text).join("")).previewId;
      const listed = await k.post(`/test/previews/${previewId}/actions/call`, { input: { o: { binding: "MEDIA", method: "list", args: [{}] } } });
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.ok(!JSON.stringify(listed.body).includes(real.id), "no real file in a preview");
      // The editor exists only in the preview: the app's routes do not know it.
      const contact = (await A.post("/contacts", { name: "Real Person", email: "real@example.com" }, owner)).body.contact.id;
      const dup = (await A.post("/contacts", { name: "Real Dup", email: "real.dup@example.com" }, owner)).body.contact.id;
      // Nor do they know it by its preview id, or by the supervisor's name.
      for (const name of ["pix-draft", previewId, `preview:${previewId}`]) {
        const s = await save(owner, encodeURIComponent(name), "crop", real.id, PNG_B);
        assert.ok([403, 404, 415].includes(s.status), `${name}: ${s.status} ${JSON.stringify(s.body)}`);
        const u = await A.post(`/plugins/${encodeURIComponent(name)}/experiences/dedupe/call`, { write: "CRM.updateContact", target: contact, input: { name: "Changed" } }, owner);
        assert.ok(u.status === 404 || u.status === 403, `${name}: ${u.status} ${JSON.stringify(u.body)}`);
        const m = await A.post(`/contacts/${contact}/merge`, { other: dup, plugin: name, experience: "dedupe" }, owner);
        assert.ok(m.status === 404 || m.status === 403 || m.status === 400, `${name}: ${m.status} ${JSON.stringify(m.body)}`);
      }
      assert.ok((await bytesOf(`/files/${real.id}`)).bytes.equals(PNG_A));
      assert.equal((await info(real.id)).file.version, 1);
      assert.equal((await A.get(`/contacts/${contact}`, owner)).body.contact.name.text, "Real Person");
      assert.equal((await A.get(`/contacts/${dup}`, owner)).status, 200, "not merged");
    } finally {
      await mcp.close().catch(() => {});
    }
  });
});

describe("the install card", () => {
  test("lists editors and media.write in plain words", () => {
    const text = textContent(bundleView(null, editorBundle("pix-card")));
    assert.match(text, /Adds an editor for files, "Open with" on each file in Media: .*Crop/);
    assert.match(text, /It may save new versions of the file it is opened on, when an Owner or a Marketer saves \(media\.write\)/);
    assert.match(text, /It never publishes or sends/);
    assert.match(text, /Adds an editor for contacts, "Open with" on each contact: .*Dedupe/);
    assert.match(text, /ask to merge another contact into it, which happens only if the person confirms/);
    assert.match(text, /Edit your files/, "the scope's title");
    assert.match(text, /a file that a page or an email uses keeps the version that was approved/, "the scope's consent text");
  });
});

// The app's side (src/shell/experience.ts): an editor's writes go to the
// item the tab is on, never an id the frame names; a merge waits for the
// app's own dialog.
describe("in the app", () => {
  const FILE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  function editorHost(info: ExperienceInfo, target: string, o: { confirm?: boolean } = {}) {
    const posted: Record<string, unknown>[] = [];
    const win = { postMessage: (m: Record<string, unknown>) => void posted.push(m) };
    const el: FrameElement = { contentWindow: win, isConnected: true, style: { height: "" }, addEventListener: () => {} };
    const saved: [string, string, string, number][] = [];
    const read: string[] = [];
    const calls: Record<string, unknown>[] = [];
    const merged: [string, string, unknown][] = [];
    const asked: [string, string][] = [];
    const contact = (id: string) => ({ id, name: { kind: "untrusted_text", text: id }, email: null, phone: null }) as unknown as Contact;
    const host = new ExperienceHost({
      client: {
        experienceCall: async (_p, _i, b) => (calls.push(b), { ok: true }),
        experienceFailed: async () => {},
        experienceSaveFile: async (p, i, fileId, blob) => (saved.push([p, i, fileId, blob.size]), { file: { id: fileId, version: 2 } }) as never,
        fileBytes: async (fileId) => (read.push(fileId), { contentType: "image/png", bytes: new Uint8Array(PNG_A).buffer }),
        getContact: async (id) => contact(id) as never,
        mergeContacts: async (keep, other, asker) => (merged.push([keep, other, asker]), { contact: contact(keep) }) as never,
      },
      navigate: () => {},
      changed: () => {},
      timers: { set: () => 0, clear: () => {}, now: () => 0 },
      token: () => "tok",
      confirmMerge: async (a, b) => (asked.push([a.id, b.id]), o.confirm ?? true),
    });
    const key = host.register({ info, role: "owner", target });
    host.attach(el, key);
    const from = (data: Record<string, unknown>) => host.onMessage({ source: win, origin: "null", data: { ...data, token: "tok" } });
    host.onMessage({ source: win, origin: "null", data: { type: "hello" } });
    return { posted, saved, read, calls, merged, asked, from };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const CROP: ExperienceInfo = { plugin: EDIT, displayName: "Editor", id: "crop", title: "Crop", mount: "file.editor" };
  const DEDUPE: ExperienceInfo = { plugin: EDIT, displayName: "Editor", id: "dedupe", title: "Dedupe", mount: "contact.editor" };
  const NOTES: ExperienceInfo = { plugin: VIEW, displayName: "Viewer", id: "dedupe", title: "Card", mount: "contact.panel" };

  test("readFile: the app reads the bytes of the file the tab is on and passes them over the channel", async () => {
    const s = editorHost(CROP, FILE_ID);
    s.from({ type: "file", seq: 1, fileId: "11111111-1111-4111-8111-111111111111" });
    await settle();
    assert.deepEqual(s.read, [FILE_ID]);
    const last = s.posted.at(-1) as { ok: boolean; value: { contentType: string; bytes: ArrayBuffer } };
    assert.equal(last.ok, true);
    assert.equal(last.value.contentType, "image/png");
    assert.ok(Buffer.from(last.value.bytes).equals(PNG_A));
    // Only a file editor may read the bytes this way.
    const p = editorHost(DEDUPE, "c-1");
    p.from({ type: "file", seq: 1 });
    await settle();
    assert.deepEqual(p.read, []);
    assert.equal(p.posted.at(-1)?.ok, false);
  });

  test("a save goes to the file the tab is on, whatever the frame names", async () => {
    const s = editorHost(CROP, FILE_ID);
    s.from({ type: "save", seq: 1, bytes: new Uint8Array(PNG_B), contentType: "image/png", fileId: "11111111-1111-4111-8111-111111111111" });
    await settle();
    assert.deepEqual(s.saved, [[EDIT, "crop", FILE_ID, PNG_B.length]]);
    assert.equal(s.posted.at(-1)?.ok, true);
    // A file editor cannot update a contact or merge.
    s.from({ type: "update", seq: 2, input: { name: "X" } });
    s.from({ type: "merge", seq: 3, other: "c-2" });
    await settle();
    assert.deepEqual(s.calls, []);
    assert.deepEqual(s.posted.slice(-2).map((m) => m.ok), [false, false]);
  });

  test("a panel cannot write; a contact editor updates its own contact", async () => {
    const p = editorHost(NOTES, "c-1");
    p.from({ type: "update", seq: 1, input: { name: "X" } });
    p.from({ type: "save", seq: 2, bytes: new Uint8Array(PNG_B) });
    await settle();
    assert.deepEqual([p.calls, p.saved], [[], []]);
    const e = editorHost(DEDUPE, "c-1");
    e.from({ type: "update", seq: 1, input: { name: "Ann" }, target: "c-9" });
    await settle();
    assert.deepEqual(e.calls, [{ write: "CRM.updateContact", target: "c-1", input: { name: "Ann" } }]);
  });

  test("a merge only after the person's yes in the app's dialog", async () => {
    const no = editorHost(DEDUPE, "c-1", { confirm: false });
    no.from({ type: "merge", seq: 1, other: "c-2" });
    await settle();
    await settle();
    assert.deepEqual(no.asked, [["c-1", "c-2"]]);
    assert.deepEqual(no.merged, []);
    assert.deepEqual(no.posted.at(-1)?.value, { merged: false });
    const yes = editorHost(DEDUPE, "c-1");
    yes.from({ type: "merge", seq: 1, other: "c-2" });
    await settle();
    await settle();
    assert.deepEqual(yes.merged, [["c-1", "c-2", { plugin: EDIT, experience: "dedupe" }]]);
    assert.equal((yes.posted.at(-1)?.value as { merged: boolean }).merged, true);
    // The dialog names both and offers both choices.
    let chose: boolean | null = null;
    const d = mergeDialog({ id: "c-1", name: { text: "Ann" }, email: "a@example.com", phone: null } as never, { id: "c-2", name: null, email: null, phone: "+15145550123" } as never, (y) => (chose = y));
    const text = textContent(d);
    assert.match(text, /Merge these contacts\?/);
    assert.match(text, /Ann a@example\.com, no phone/);
    assert.match(text, /\(no name\) no email, \+15145550123/);
    assert.match(text, /A stop on marketing email moves too; an agreement does not/);
    const confirm = findAll(d, (n) => (n as VElement).attrs?.id === "merge-confirm")[0] as VElement;
    (confirm.on.click as (e: unknown) => void)({});
    assert.equal(chose, true);
  });
});
