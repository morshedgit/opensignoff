// Issue #350: share links. A plugin with gate.share asks for approval of an
// item that names files; once an Owner or a Marketer approves it, GATE.shareLink
// gives a short-lived link on the business site, signed by the core, to
// exactly the version shown on the card. The files never become public; a
// change or a withdrawal stops every link at once; another plugin cannot share.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { approvalProblems, headline, shareItemParts } from "../src/shell/approvals.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { textContent } from "../src/shell/vdom.ts";
import { signShare } from "../worker/kernel/share.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";
import { api, bundle, setBusiness, type Session } from "./kit.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
const PNG_2 = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000002", "hex");
const PDF = Buffer.from("%PDF-1.4\n%share test\n");

const SHARER = "share-one";
const OTHER = "share-two";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

// A neutral plugin: a "doc" kind with a file, an optional second file, and a
// note on the card.
function sharer(name: string, share: string[] = ["file", "extra"]): Bundle {
  const b = bundle({ name, scopes: ["gate.share", "store.write"] });
  const m = JSON.parse(b["manifest.json"]);
  m.store = {
    kinds: [
      {
        name: "doc",
        title: "Download",
        plural: "Downloads",
        fields: [
          { name: "note", title: "Note", type: "text" },
          { name: "file", title: "File", type: "file", required: true },
          { name: "extra", title: "Extra", type: "image" },
        ],
        approval: { card: { fields: ["note"] }, share },
      },
    ],
  };
  return { ...b, "manifest.json": JSON.stringify(m) };
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}
async function stub(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const res = await k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result as { ok: boolean; value?: any; error?: string };
}
async function stubOk(plugin: string, binding: string, method: string, args: unknown[] = []) {
  const r = await stub(plugin, binding, method, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value;
}
async function pub(path: string) {
  const e = (await k.post("/test/public-loopback", { path })).body as { status: number; headers: [string, string][]; body: string };
  return { status: e.status, headers: Object.fromEntries(e.headers) as Record<string, string>, bytes: Buffer.from(e.body, "base64") };
}
async function card(id: string) {
  const r = await A.get(`/approvals/${id}`, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}
async function decide(id: string, decision: "approve" | "reject") {
  const c = await card(id);
  const r = await A.post(`/approvals/${id}/decision`, { decision, shownDigest: await payloadDigest(c.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function uploaded(bytes: Buffer, name: string): Promise<string> {
  const r = await A.upload(owner, bytes, name);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.file.id;
}
async function item(plugin: string, data: Record<string, unknown>, id?: string): Promise<string> {
  return (await stubOk(plugin, "STORE", "save", [`${plugin}.doc`, { ...(id ? { id } : {}), name: "Price list", data }])).id;
}
async function ask(plugin: string, itemId: string): Promise<string> {
  const r = await stubOk(plugin, "GATE", "ask", [{ item: itemId }]);
  assert.equal(r.status, "pending_approval", JSON.stringify(r));
  return r.approvalId;
}
const pathOf = (url: string) => new URL(url).pathname;

before(async () => {
  k = await startKernel({ vars: { PUBLIC_ORIGIN: "https://example.com" } });
  A = api(k);
  owner = await A.setup();
  await setBusiness(A, owner);
  await install(sharer(SHARER));
  await install(sharer(OTHER));
});
after(async () => {
  await k?.stop();
});

describe("the contract", () => {
  test("approval.share needs gate.share, file or image fields, and no send settings", () => {
    assert.deepEqual(validateBundle(sharer("share-ok")).errors ?? [], []);
    const withScopes = (scopes: string[], approval: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const b = sharer("share-bad");
      const m = JSON.parse(b["manifest.json"]);
      m.scopes = scopes;
      m.store.kinds[0].approval = { card: { fields: ["note"] }, ...approval };
      Object.assign(m.store.kinds[0], extra);
      return validateBundle({ ...b, "manifest.json": JSON.stringify(m) }).errors ?? [];
    };
    const has = (errs: unknown[], re: RegExp) => assert.ok(errs.some((e) => re.test(JSON.stringify(e))), JSON.stringify(errs));
    has(withScopes(["gate.send", "store.write"], { share: ["file"] }), /gate\.share/);
    has(withScopes(["gate.share", "store.write"], { share: ["note"] }), /file or image/);
    has(withScopes(["gate.share", "store.write"], { share: ["file"], purpose: "marketing" }), /purpose/);
    has(withScopes(["gate.share", "store.write"], { share: [] }), /share/);
    has(withScopes(["gate.share", "store.write"], { share: ["file", "file"] }), /share/);
  });
});

describe("a share item", () => {
  test("gives links only after the yes, to the approved version, never public", async () => {
    const fileId = await uploaded(PNG, "price-list.png");
    const pdfId = await uploaded(PDF, "terms.pdf");
    const id = await item(SHARER, { note: "For visitors", file: pdfId, extra: fileId });
    const approvalId = await ask(SHARER, id);

    // The card: the plain-words notice, both files at their version, no problems.
    const c = await card(approvalId);
    assert.equal(c.payload.kind, "share_item");
    assert.deepEqual(approvalProblems(c), []);
    assert.deepEqual(c.payload.share.map((f: any) => [f.field, f.id, f.version]), [["file", pdfId, 1], ["extra", fileId, 1]]);
    assert.match(textContent(shareItemParts(approvalId, c.payload, SHARER).lead), /may give anyone a download link to these files/);
    assert.match(JSON.stringify(headline(c)), /download links to 2 files/);
    assert.equal(c.summary.kind, "share_item");
    assert.equal(c.summary.files, 2);

    // Waiting: no link.
    const waiting = await stub(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.equal(waiting.ok, false);
    assert.match(waiting.error!, /waiting for approval/);

    await decide(approvalId, "approve");
    // Nothing became public.
    assert.equal((await pub(`/_os/m/${pdfId}/v1/terms.pdf`)).status, 404);

    const link = await stubOk(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.ok(link.url.startsWith("https://example.com/_os/s/"), link.url);
    assert.equal(link.version, 1);
    assert.equal(link.name, "terms.pdf");
    const left = Date.parse(link.expiresAt) - Date.now();
    assert.ok(left > 14 * 60_000 && left <= 15 * 60_000 + 5000, String(left));
    const got = await pub(pathOf(link.url));
    assert.equal(got.status, 200);
    assert.deepEqual(got.bytes, PDF);
    assert.equal(got.headers["cache-control"], "no-store");
    assert.equal(got.headers["x-content-type-options"], "nosniff");
    assert.equal(got.headers["referrer-policy"], "no-referrer");

    // A new version of the file: the link still gives the approved bytes.
    const img = await stubOk(SHARER, "GATE", "shareLink", [id, fileId]);
    const saved = await k.post(`/test/files/${fileId}/versions`, { data: PNG_2.toString("base64") });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual((await pub(pathOf(img.url))).bytes, PNG);
    const again = await stubOk(SHARER, "GATE", "shareLink", [id, fileId]);
    assert.equal(again.version, 1);
    assert.deepEqual((await pub(pathOf(again.url))).bytes, PNG);

    // Each link given out is counted.
    const status = await stubOk(SHARER, "GATE", "status", [id]);
    assert.equal(status.share, true);
    assert.deepEqual(status.files.map((f: any) => [f.id, f.links]), [[pdfId, 1], [fileId, 2]]);
    assert.equal((await card(approvalId)).standing.links, 3);

    // A file the approval does not cover: refused.
    const stray = await uploaded(PNG, "stray.png");
    const r = await stub(SHARER, "GATE", "shareLink", [id, stray]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /not one of the files/);

    // Another plugin cannot share this item.
    const theirs = await stub(OTHER, "GATE", "shareLink", [id, pdfId]);
    assert.equal(theirs.ok, false);

    // A share item sends no email.
    const send = await stub(SHARER, "GATE", "send", [{ under: id, to: "00000000-0000-4000-8000-000000000000", subject: "x", html: "<p>x</p>", text: "x" }]);
    assert.equal(send.ok, false);
    assert.match(send.error!, /not granted/);

    // Tampered, wrong-version and expired links are a plain 404.
    const token = pathOf(link.url).slice("/_os/s/".length);
    const parts = token.split(".");
    const flip = (s: string) => (s[0] === "A" ? `B${s.slice(1)}` : `A${s.slice(1)}`);
    assert.equal((await pub(`/_os/s/${[...parts.slice(0, 4), flip(parts[4])].join(".")}`)).status, 404);
    const wrongVersion = await signShare({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { approvalId, fileId: pdfId, version: 2, exp: Math.floor(Date.now() / 1000) + 600 });
    assert.equal((await pub(`/_os/s/${wrongVersion}`)).status, 404);
    const otherFile = await signShare({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { approvalId, fileId: stray, version: 1, exp: Math.floor(Date.now() / 1000) + 600 });
    assert.equal((await pub(`/_os/s/${otherFile}`)).status, 404);
    const expired = await signShare({ VAULT_KEY: TEST_SECRETS.VAULT_KEY }, { approvalId, fileId: pdfId, version: 1, exp: Math.floor(Date.now() / 1000) - 1 });
    assert.equal((await pub(`/_os/s/${expired}`)).status, 404);
    assert.equal((await pub("/_os/s/not-a-token")).status, 404);

    // A withdrawal stops every link at once, ones already given out too.
    const w = await A.post(`/approvals/${approvalId}/withdraw`, {}, owner);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal((await pub(pathOf(link.url))).status, 404);
    const after = await stub(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.equal(after.ok, false);
    assert.match(after.error!, /withdrawn/);
  });

  test("a change to the item ends it; a rejection gives no link", async () => {
    const pdfId = await uploaded(PDF, "menu.pdf");
    const id = await item(SHARER, { note: "Menu", file: pdfId });
    const approvalId = await ask(SHARER, id);
    await decide(approvalId, "approve");
    const link = await stubOk(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.equal((await pub(pathOf(link.url))).status, 200);
    await item(SHARER, { note: "Menu, edited", file: pdfId }, id);
    // The save alone stops the link already given out.
    assert.equal((await pub(pathOf(link.url))).status, 404);
    assert.equal((await card(approvalId)).standing.state, "changed");
    const r = await stub(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.equal(r.ok, false);
    assert.match(r.error!, /changed/);

    const second = await ask(SHARER, id);
    await decide(second, "reject");
    const no = await stub(SHARER, "GATE", "shareLink", [id, pdfId]);
    assert.equal(no.ok, false);
  });

  // An approved item of plugin p with one PDF, and a link to it that works.
  async function shared(p: string): Promise<{ id: string; approvalId: string; url: string }> {
    const pdfId = await uploaded(PDF, `${p}.pdf`);
    const id = await item(p, { note: p, file: pdfId });
    const approvalId = await ask(p, id);
    await decide(approvalId, "approve");
    const link = await stubOk(p, "GATE", "shareLink", [id, pdfId]);
    assert.equal((await pub(pathOf(link.url))).status, 200);
    return { id, approvalId, url: link.url };
  }

  test("after a withdrawal and a new yes, an old link stays dead; a shared file cannot be deleted from Media", async () => {
    const s = await shared(SHARER);
    const fileId = new URL(s.url).pathname.split(".")[1];
    const busy = await A.post(`/files/${fileId}/delete`, {}, owner);
    assert.equal(busy.status, 409, JSON.stringify(busy.body));
    assert.match(JSON.stringify(busy.body), /share item/);
    const w = await A.post(`/approvals/${s.approvalId}/withdraw`, {}, owner);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const again = await ask(SHARER, s.id);
    await decide(again, "approve");
    assert.equal((await pub(pathOf(s.url))).status, 404, "the old approval's link");
    const fresh = await stubOk(SHARER, "GATE", "shareLink", [s.id, fileId]);
    assert.equal((await pub(pathOf(fresh.url))).status, 200);
  });

  test("deleting the item, an uninstall and an upgrade that drops the share stop links given out", async () => {
    const del = await shared(SHARER);
    await stubOk(SHARER, "STORE", "delete", [`${SHARER}.doc`, del.id]);
    assert.equal((await pub(pathOf(del.url))).status, 404, "deleted item");

    const gone = "share-gone";
    await install(sharer(gone));
    const g = await shared(gone);
    const u = await A.post(`/plugins/${gone}/uninstall`, { deleteData: false }, owner);
    assert.equal(u.status, 202, JSON.stringify(u.body));
    await k.post(`/test/approvals/${u.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal((await pub(pathOf(g.url))).status, 404, "uninstalled");

    // An upgrade whose kind no longer declares approval.share.
    const plain = "share-plain";
    await install(sharer(plain));
    const pl = await shared(plain);
    const nb = sharer(plain);
    const nm = JSON.parse(nb["manifest.json"]);
    nm.version = "1.1.0";
    delete nm.store.kinds[0].approval;
    const up = await k.post(`/test/plugins/${plain}/upgrade`, { bundle: { ...nb, "manifest.json": JSON.stringify(nm) } });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal((await pub(pathOf(pl.url))).status, 404, "approval.share dropped");
    assert.equal((await card(pl.approvalId)).standing.state, "withdrawn");

    // An upgrade that turns the kind into an email kind (gate.send instead of
    // gate.share): the share approval ends and never counts as a send one.
    const esc = "share-esc";
    await install(sharer(esc));
    const e = await shared(esc);
    const eb = bundle({ name: esc, version: "1.1.0", scopes: ["gate.send", "store.write", "crm.contacts.write"] });
    const em = JSON.parse(eb["manifest.json"]);
    em.store = {
      kinds: [
        {
          name: "doc",
          title: "Download",
          plural: "Downloads",
          fields: [
            { name: "note", title: "Note", type: "text" },
            { name: "file", title: "File", type: "file" },
            { name: "extra", title: "Extra", type: "image" },
            { name: "to", title: "To", type: "json" },
          ],
          approval: { purpose: "transactional", card: { fields: ["note"] }, audience: "to" },
        },
      ],
    };
    const up2 = await k.post(`/test/plugins/${esc}/upgrade`, { bundle: { ...eb, "manifest.json": JSON.stringify(em) } });
    assert.equal(up2.status, 202, JSON.stringify(up2.body));
    await k.post(`/test/approvals/${up2.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal((await pub(pathOf(e.url))).status, 404, "gate.share dropped");
    assert.equal((await card(e.approvalId)).standing.state, "withdrawn");
    const contact = await stubOk(esc, "CRM", "upsertContact", [{ email: "visitor@example.com", name: "Visitor" }]);
    const send = await stub(esc, "GATE", "send", [{ under: e.id, to: contact.contact.id, subject: "x", html: "<p>x</p>", text: "x" }]);
    assert.equal(send.ok, false, JSON.stringify(send));
  });

  test("a plugin holding gate.send too still emails nothing under a share item", async () => {
    const both = "share-both";
    const b = sharer(both);
    const m = JSON.parse(b["manifest.json"]);
    m.scopes = ["gate.share", "gate.send", "store.write", "crm.contacts.write"];
    await install({ ...b, "manifest.json": JSON.stringify(m) });
    const s = await shared(both);
    const contact = await stubOk(both, "CRM", "upsertContact", [{ email: "both@example.com", name: "Both" }]);
    const send = await stub(both, "GATE", "send", [{ under: s.id, to: contact.contact.id, subject: "x", html: "<p>x</p>", text: "x" }]);
    assert.equal(send.ok, false, JSON.stringify(send));
    assert.match(send.error!, /shares files/);
  });

  test("a Marketer may decide a share card; Staff may not", async () => {
    const marketer = await A.addUser(owner, "marketer", "m@example.test");
    const staff = await A.addUser(owner, "staff", "s@example.test");
    const pdfId = await uploaded(PDF, "roles.pdf");
    const id = await item(SHARER, { note: "Roles", file: pdfId });
    const approvalId = await ask(SHARER, id);
    const c = await card(approvalId);
    const shown = await payloadDigest(c.payload);
    const s = await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: shown }, staff);
    assert.ok(s.status === 403 || s.status === 404, JSON.stringify(s.body));
    const m = await A.post(`/approvals/${approvalId}/decision`, { decision: "approve", shownDigest: shown }, marketer);
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.equal((await stub(SHARER, "GATE", "shareLink", [id, pdfId])).ok, true);
  });

  test("an item with no file asks for nothing; a file that is not in Media cannot be saved", async () => {
    const pngId = await uploaded(PNG, "only.png");
    const none = await stub(SHARER, "STORE", "save", [`${SHARER}.doc`, { name: "Broken", data: { file: "00000000-0000-4000-8000-000000000000" } }]);
    assert.equal(none.ok, false);
    const narrow = sharer("share-narrow", ["extra"]);
    await install(narrow);
    const id = await item("share-narrow", { file: pngId });
    const r = await stub("share-narrow", "GATE", "ask", [{ item: id }]);
    assert.equal(r.ok, false, JSON.stringify(r));
  });

  test("a preview gives no links", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "preview" }, owner);
    const mcp = new Client({ name: "opensignoff-test", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const r = (await mcp.callTool({ name: "preview_plugin", arguments: { bundle: sharer("share-draft") } })) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(r.isError, true, r.content.map((c) => c.text).join(""));
      const previewId = JSON.parse(r.content.map((c) => c.text).join("")).previewId;
      const res = await k.post(`/test/previews/${previewId}/actions/call`, { input: { o: { binding: "GATE", method: "shareLink", args: ["x", "y"] } } });
      assert.equal(res.body.result?.ok, false, JSON.stringify(res.body));
      assert.match(res.body.result.error, /preview gives no links/);
    } finally {
      await mcp.close();
    }
  });
});
