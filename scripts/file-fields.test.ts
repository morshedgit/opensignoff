// Issue #295 (docs/kernel.md section 27, docs/contract.md section 3): file
// fields declared by plugins (media.fields), shown and edited on a file in
// Media and filtered by; actions on a file and on a contact with input
// checked by the kernel; contact filters; and another plugin kept away from
// a plugin's fields.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fileFieldProblem, validateBundle, validateUpgrade, type Bundle, type FileFieldDecl } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { KernelClient, MediaFile, MountAction } from "../src/shell/client.ts";
import { ContactsView } from "../src/shell/contacts-view.ts";
import { MediaView } from "../src/shell/media-view.ts";
import { ContactView } from "../src/shell/contact-view.ts";
import { bundleView } from "../src/shell/approvals.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, required, properties });

type Opts = { media?: unknown; contacts?: unknown; scopes?: string[]; caption?: Record<string, unknown> };
function tagger(o: Opts = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "tagger",
      displayName: "Tagger",
      version: "1.0.0",
      description: "Alt text, a kind and tags on files; a level on contacts.",
      author: { name: "morshedgit" },
      scopes: o.scopes ?? ["media.fields", "crm.fields.write", "crm.contacts.write", "media.import"],
      http: { allowedHosts: ["example.com"] },
      media: o.media ?? {
        fields: [
          { name: "alt", title: "Alt text", type: "text", max: 120 },
          { name: "kind", title: "Kind", type: "choice", options: ["photo", "logo"] },
          { name: "tags", title: "Tags", type: "tags" },
        ],
        actions: ["caption"],
      },
      contacts: o.contacts ?? { actions: ["note"] },
      contactFields: [{ name: "level", title: "Level", type: "choice", options: ["gold", "silver"] }],
      actions: [
        {
          name: "caption",
          kind: "command",
          title: "Caption",
          description: "Sets a file's alt text.",
          roles: ["owner", "marketer"],
          inputSchema: obj({ fileId: { type: "string" }, text: { type: "string" } }, ["fileId", "text"]),
          input: [{ name: "text", title: "Caption", type: "text", required: true }],
          ...o.caption,
        },
        {
          name: "note",
          kind: "command",
          title: "Note",
          description: "Notes a word for a contact.",
          inputSchema: obj({ contactId: { type: "string" }, word: { type: "string" } }, ["contactId"]),
          input: [{ name: "word", title: "Word", type: "choice", options: ["hi", "bye"] }],
        },
        { name: "setLevel", kind: "command", description: "Sets a contact's level.", inputSchema: obj({ contactId: { type: "string" }, level: { type: "string" } }, ["contactId", "level"]) },
        { name: "tagVip", kind: "command", description: "Tags a contact vip.", inputSchema: obj({ email: { type: "string" } }, ["email"]) },
        {
          name: "cover",
          kind: "command",
          description: "Takes an image.",
          inputSchema: obj({ image: { type: "string" } }, ["image"]),
          input: [{ name: "image", title: "Image", type: "image", required: true }],
        },
        { name: "grab", kind: "command", description: "Copies a file in.", inputSchema: obj({}) },
        { name: "mine", kind: "query", description: "This plugin's values on a file.", inputSchema: obj({ fileId: { type: "string" } }, ["fileId"]) },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": `export default { actions: {
      async caption(i: { fileId: string; text: string }, ctx: any) { await ctx.env.MEDIA.setFileFields(i.fileId, { alt: i.text }); return "Captioned."; },
      async note(i: { contactId: string; word?: string }) { return "Noted " + (i.word ?? "nothing") + " for " + i.contactId + "."; },
      async setLevel(i: { contactId: string; level: string }, ctx: any) { return ctx.env.CRM.setContactFields(i.contactId, { level: i.level }); },
      async tagVip(i: { email: string }, ctx: any) { return (await ctx.env.CRM.upsertContact({ email: i.email, tags: ["vip"] })).contact.id; },
      async cover(i: { image: string }) { return "Cover " + i.image + "."; },
      async grab(_i: unknown, ctx: any) { return (await ctx.env.MEDIA.import({ url: "https://example.com/a.png" })).id; },
      async mine(i: { fileId: string }, ctx: any) { return ctx.env.MEDIA.getFileFields(i.fileId); },
    } };`,
  };
}

// Another plugin with a file field of the same name, and media.read.
function other(): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "other",
      displayName: "Other",
      version: "1.0.0",
      description: "Tries to reach the tagger's fields.",
      author: { name: "morshedgit" },
      scopes: ["media.fields", "media.read"],
      media: { fields: [{ name: "alt", title: "Its own alt", type: "text" }] },
      actions: [
        { name: "read", kind: "query", description: "Reads.", inputSchema: obj({ fileId: { type: "string" } }, ["fileId"]) },
        { name: "write", kind: "command", description: "Writes.", inputSchema: obj({ fileId: { type: "string" }, values: { type: "object" } }, ["fileId", "values"]) },
        { name: "find", kind: "query", description: "Lists.", inputSchema: obj({ text: { type: "string" } }, ["text"]) },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": `export default { actions: {
      async read(i: { fileId: string }, ctx: any) { return ctx.env.MEDIA.getFileFields(i.fileId); },
      async write(i: { fileId: string; values: any }, ctx: any) { return ctx.env.MEDIA.setFileFields(i.fileId, i.values); },
      async find(i: { text: string }, ctx: any) { return (await ctx.env.MEDIA.list({ text: i.text })).files.map((f: any) => f.id); },
    } };`,
  };
}

// A plugin with media.read and no media.fields: it has no field methods.
function reader(): Bundle {
  const b = other();
  const m = JSON.parse(b["manifest.json"]);
  m.name = "reader";
  m.displayName = "Reader";
  m.scopes = ["media.read"];
  delete m.media;
  return { ...b, "manifest.json": JSON.stringify(m) };
}

const codes = (b: Bundle) => validateBundle(b).errors.map((e) => `${e.code} ${e.path}`);

describe("the validator (issue #295)", () => {
  test("accepts file fields, file actions and contact actions that name what the plugin has", () => {
    assert.deepEqual(codes(tagger()), []);
    assert.deepEqual(codes(other()), []);
  });

  test("file fields need media.fields", () => {
    assert.ok(codes(tagger({ scopes: ["crm.fields.write", "crm.contacts.read"] })).includes("manifest.scope-missing /media/fields"));
  });

  test("a field's options, min and max fit its type", () => {
    const one = (f: Record<string, unknown>) => codes(tagger({ media: { fields: [f] } }));
    assert.deepEqual(one({ name: "k", title: "K", type: "choice" }), ["manifest.file-field /media/fields/0"]);
    assert.deepEqual(one({ name: "k", title: "K", type: "tags", options: ["a"] }), ["manifest.file-field /media/fields/0"]);
    assert.deepEqual(one({ name: "k", title: "K", type: "text", min: 1 }), ["manifest.file-field /media/fields/0/min"]);
    assert.deepEqual(one({ name: "k", title: "K", type: "text", max: 9000 }), ["manifest.file-field /media/fields/0/max"]);
    assert.ok(codes(tagger({ media: { fields: [{ name: "k", title: "K", type: "json" }] } })).some((c) => c.startsWith("schema.")));
  });

  test("a file action takes fileId and asks for nothing under it; a contact action takes contactId", () => {
    const fields = JSON.parse(tagger()["manifest.json"]).media.fields;
    assert.deepEqual(codes(tagger({ media: { fields, actions: ["nope"] } })), ["manifest.mount-action /media/actions/0"]);
    assert.deepEqual(codes(tagger({ contacts: { actions: ["caption"] } })), ["manifest.mount-action /contacts/actions/0"]);
    const asks = tagger({ caption: { inputSchema: obj({ fileId: { type: "string" }, text: { type: "string" } }, ["fileId"]), input: [{ name: "fileId", title: "File", type: "text" }] } });
    assert.ok(codes(asks).includes("manifest.action-input /actions/0/input/0/name"), codes(asks).join());
  });

  test("a new or changed file field needs consent again; actions on screens alone do not", () => {
    const base = tagger();
    const more = tagger({ media: { fields: [...JSON.parse(base["manifest.json"]).media.fields, { name: "folder", title: "Folder", type: "text" }], actions: ["caption"] } });
    const up = validateUpgrade(base, { ...more, "manifest.json": more["manifest.json"].replace('"1.0.0"', '"1.1.0"') });
    assert.deepEqual(up.changedFileFields, ["folder"]);
    assert.equal(up.needsConsent, true);
    const fewer = tagger({ media: { fields: [{ name: "alt", title: "Alt text", type: "text", max: 120 }] } });
    const down = validateUpgrade(base, { ...fewer, "manifest.json": fewer["manifest.json"].replace('"1.0.0"', '"1.1.0"') });
    assert.deepEqual(down.removedFileFields.sort(), ["kind", "tags"]);
    const moved = tagger({ media: { ...JSON.parse(base["manifest.json"]).media, actions: undefined }, contacts: { actions: ["note"] } });
    const same = validateUpgrade(base, { ...moved, "manifest.json": moved["manifest.json"].replace('"1.0.0"', '"1.1.0"') });
    assert.equal(same.needsConsent, false);
  });

  test("values are checked by type: tags are short, different and trimmed", () => {
    const tags: FileFieldDecl = { name: "tags", title: "Tags", type: "tags" };
    assert.equal(fileFieldProblem(tags, ["a", "b"]), null);
    for (const bad of [[], ["a", "a"], [" a"], ["x".repeat(41)], ["red,blue"], "a", [1]]) assert.notEqual(fileFieldProblem(tags, bad), null, JSON.stringify(bad));
    assert.notEqual(fileFieldProblem({ name: "alt", title: "Alt", type: "text" }, "two\nlines"), null);
    assert.notEqual(fileFieldProblem({ name: "n", title: "N", type: "number", min: 0 }, -1), null);
  });
});

describe("the kernel (issue #295)", () => {
  let k: Started;
  let A: ReturnType<typeof api>;
  let owner: Session;
  let staff: Session;
  let fileId: string;
  let otherFile: string;
  let ann: string;
  let bob: string;
  const run = (plugin: string, action: string, input: unknown, s: Session = owner) => A.post(`/plugins/${plugin}/actions/${action}`, { input }, s);
  const ids = async (q: string) => ((await A.get(`/files${q}`, staff)).body.files as { id: string }[]).map((f) => f.id);

  before(async () => {
    k = await startKernel();
    A = api(k);
    owner = await A.setup("owner@example.com");
    staff = await A.addUser(owner, "staff", "staff@example.com");
    for (const b of [tagger(), other(), reader()]) {
      const res = await k.post("/test/plugins/install", { bundle: b });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    }
    const up = await A.upload(owner, PNG, "door.png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    fileId = up.body.file.id;
    otherFile = (await A.upload(owner, PNG, "window.png")).body.file.id;
    ann = (await A.post("/contacts", { name: "Ann", email: "ann@example.com" }, owner)).body.contact.id;
    bob = (await A.post("/contacts", { name: "Bob", email: "bob@example.com" }, owner)).body.contact.id;
  });

  after(async () => {
    await k?.stop();
  });

  test("a person saves a plugin's file fields on a file; the file's details show them", async () => {
    const r = await A.post(`/files/${fileId}/fields`, { plugin: "tagger", values: { alt: "A red door", kind: "photo", tags: ["door", "red"] } }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const info = (await A.get(`/files/${fileId}/info`, staff)).body;
    const t = info.fields.find((p: { plugin: string }) => p.plugin === "tagger");
    assert.equal(t.displayName, "Tagger");
    assert.deepEqual(Object.fromEntries(t.fields.map((f: { name: string; value: unknown }) => [f.name, f.value])), { alt: "A red door", kind: "photo", tags: ["door", "red"] });
    // The other plugin's field of the same name is its own, and empty.
    assert.equal(info.fields.find((p: { plugin: string }) => p.plugin === "other").fields[0].value, null);
    // The plugin reads them too.
    assert.deepEqual((await run("tagger", "mine", { fileId })).body.result, { alt: "A red door", kind: "photo", tags: ["door", "red"] });
  });

  test("negative: Staff may not save them, and a value that does not fit is refused whole", async () => {
    assert.equal((await A.post(`/files/${fileId}/fields`, { plugin: "tagger", values: { alt: "x" } }, staff)).status, 403);
    const bad = await A.post(`/files/${fileId}/fields`, { plugin: "tagger", values: { alt: "Blue", kind: "poster" } }, owner);
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    const unknown = await A.post(`/files/${fileId}/fields`, { plugin: "tagger", values: { folder: "x" } }, owner);
    assert.equal(unknown.status, 400);
    assert.equal((await A.post(`/files/no-such/fields`, { plugin: "tagger", values: { alt: "x" } }, owner)).status, 404);
    assert.equal((await A.post(`/files/${fileId}/fields`, { plugin: "nobody", values: { alt: "x" } }, owner)).status, 400);
    assert.deepEqual((await run("tagger", "mine", { fileId })).body.result.alt, "A red door", "nothing changed");
  });

  test("Media filters by a choice or a tags field, and the search matches their text", async () => {
    assert.deepEqual(await ids("?f.tagger.tags=red"), [fileId]);
    assert.deepEqual(await ids("?f.tagger.kind=photo"), [fileId]);
    assert.deepEqual(await ids("?f.tagger.kind=logo"), []);
    assert.deepEqual(await ids("?text=red%20door"), [fileId]);
    // Tags are matched as tags, never as their JSON.
    assert.deepEqual(await ids("?text=%5B"), []);
    assert.deepEqual(await ids("?text=%22"), []);
    assert.deepEqual(await ids("?text=doo"), [fileId], "a tag, and the alt text");
    // A tag with a comma is refused, so a save never splits one in two.
    assert.equal((await A.post(`/files/${fileId}/fields`, { plugin: "tagger", values: { tags: ["red,blue"] } }, owner)).status, 400);
    assert.deepEqual((await ids("?text=window")).sort(), [otherFile]);
    assert.equal((await A.get("/files?f.tagger.alt=x", staff)).status, 400, "a text field is not a filter");
    assert.equal((await A.get("/files?f.tagger.kind=poster", staff)).status, 400);
    const m = (await A.get("/mounts/media", staff)).body;
    assert.deepEqual(m.filters.map((f: { field: string; values: string[] }) => `${f.field}:${f.values.join("|")}`), ["kind:photo|logo", "tags:door|red"]);
    assert.deepEqual(m.actions.map((a: { plugin: string; name: string; roles: string[] }) => `${a.plugin}.${a.name}:${a.roles.join("|")}`), ["tagger.caption:owner|marketer"]);
    assert.equal(m.actions[0].input[0].name, "text");
  });

  test("another plugin cannot read or write the tagger's fields, nor find a file by them", async () => {
    const read = await run("other", "read", { fileId });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.result, {}, "only its own, empty");
    const write = await run("other", "write", { fileId, values: { kind: "logo" } });
    assert.equal(write.status, 500, JSON.stringify(write.body));
    assert.match(JSON.stringify(write.body), /kind/, "refused: kind is not one of its fields");
    const own = await run("other", "write", { fileId, values: { alt: "Mine" } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual((await run("tagger", "mine", { fileId })).body.result, { alt: "A red door", kind: "photo", tags: ["door", "red"] }, "the tagger's are as they were");
    // Its MEDIA.list searches names only.
    assert.deepEqual((await run("other", "find", { text: "red door" })).body.result, []);
    // A plugin without media.fields has no such methods.
    const none = await run("reader", "read", { fileId });
    assert.equal(none.status, 500, JSON.stringify(none.body));
    assert.match(JSON.stringify(none.body), /getFileFields/);
  });

  test("a file action with input runs with { fileId, ...input }, checked by the kernel", async () => {
    const ok = await run("tagger", "caption", { fileId, text: "The front door" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.result, "Captioned.");
    assert.equal((await run("tagger", "mine", { fileId })).body.result.alt, "The front door");
    const empty = await run("tagger", "caption", { fileId, text: "" });
    assert.equal(empty.status, 400, "a required input");
    const gone = await run("tagger", "caption", { fileId: "00000000-0000-4000-8000-000000000000", text: "x" });
    assert.equal(gone.status, 400, JSON.stringify(gone.body));
    assert.ok(gone.body.error.issues.some((i: { path: string }) => i.path === "/fileId"));
    assert.equal((await run("tagger", "caption", { fileId, text: "x" }, staff)).status, 403, "roles");
  });

  test("contacts: a plugin action with input, and filters by tag and by a choice field", async () => {
    assert.equal((await run("tagger", "setLevel", { contactId: ann, level: "gold" })).status, 200);
    await A.post(`/contacts/${bob}`, { name: "Bob" }, owner);
    const note = await run("tagger", "note", { contactId: ann, word: "hi" }, staff);
    assert.equal(note.status, 200, JSON.stringify(note.body));
    assert.equal(note.body.result, `Noted hi for ${ann}.`);
    const bad = await run("tagger", "note", { contactId: ann, word: "maybe" }, staff);
    assert.equal(bad.status, 400);
    const gone = await run("tagger", "note", { contactId: "no-such-contact" }, staff);
    assert.equal(gone.status, 400);
    assert.ok(gone.body.error.issues.some((i: { path: string }) => i.path === "/contactId"));
    const list = async (q: string) => ((await A.get(`/contacts${q}`, staff)).body.contacts as { id: string }[]).map((c) => c.id);
    assert.deepEqual(await list("?f.tagger.level=gold"), [ann]);
    assert.deepEqual(await list("?f.tagger.level=silver"), []);
    assert.equal((await A.get("/contacts?f.tagger.level=bronze", staff)).status, 400);
    const m = (await A.get("/mounts/contacts", staff)).body;
    assert.deepEqual(m.filters.fields.map((f: { field: string }) => f.field), ["level"]);
    assert.deepEqual(m.actions.map((a: { name: string }) => a.name), ["note"]);
  });

  test("a contact's tag filters the list", async () => {
    // Tags come from plugins and forms.
    const t = await run("tagger", "tagVip", { email: "bob@example.com" });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    const list = ((await A.get("/contacts?tag=vip", staff)).body.contacts as { id: string }[]).map((c) => c.id);
    assert.deepEqual(list, [bob]);
    assert.deepEqual((await A.get("/mounts/contacts", staff)).body.filters.tags, ["vip"]);
  });

  test("a preview reads no real file or contact: only ids made in the preview are taken", async () => {
    const t = await A.post("/mcp/tokens", { userId: owner.user.id, label: "ai" }, owner);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const mcp = new Client({ name: "opensignoff-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } } as never);
    await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
    try {
      const tool = async (name: string, args: Record<string, unknown>) => {
        const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { isError: r.isError === true, value: JSON.parse(r.content.map((c) => c.text).join("")) };
      };
      const pv = await tool("preview_plugin", { bundle: tagger() });
      assert.equal(pv.isError, false, JSON.stringify(pv.value));
      const call = (action: string, input: Record<string, unknown>) => tool("preview_call_action", { previewId: pv.value.previewId, action, input });
      const g = await call("grab", {});
      assert.equal(g.isError, false, JSON.stringify(g.value));
      const made = g.value.result.value ?? g.value.result.data ?? g.value.result;
      assert.match(made, /^[0-9a-f-]{36}$/);
      // fileId: a real file is not one in a preview, nor a made-up id; one
      // the preview imported is.
      assert.equal((await call("caption", { fileId: crypto.randomUUID(), text: "x" })).isError, true);
      const real = await call("caption", { fileId, text: "x" });
      assert.equal(real.isError, true);
      assert.match(JSON.stringify(real.value.error), /fileId must be the id of a file imported in this preview/);
      const ok = await call("caption", { fileId: made, text: "x" });
      assert.equal(ok.isError, false, JSON.stringify(ok.value));
      // An image input: the same.
      const img = await call("cover", { image: fileId });
      assert.equal(img.isError, true);
      assert.match(JSON.stringify(img.value.error), /image must be the id of an image imported in this preview/);
      const cover = await call("cover", { image: made });
      assert.equal(cover.isError, false, JSON.stringify(cover.value));
      // contactId: a real contact is not one; one the preview's store made is.
      const realContact = await call("note", { contactId: ann });
      assert.equal(realContact.isError, true);
      assert.match(JSON.stringify(realContact.value.error), /contactId must be the id of a contact made in this preview/);
      const c = await call("tagVip", { email: "pv@example.com" });
      assert.equal(c.isError, false, JSON.stringify(c.value));
      const pvContact = c.value.result.value ?? c.value.result.data ?? c.value.result;
      const noted = await call("note", { contactId: pvContact, word: "hi" });
      assert.equal(noted.isError, false, JSON.stringify(noted.value));
    } finally {
      await mcp.close().catch(() => {});
    }
  });

  test("an uninstall with its data deletes the values; a fresh install starts with none", async () => {
    assert.equal((await A.post(`/files/${otherFile}/fields`, { plugin: "tagger", values: { alt: "A window", tags: ["glass"] } }, owner)).status, 200);
    const un = await A.post("/plugins/tagger/uninstall", { deleteData: true }, owner);
    assert.equal(un.status, 202, JSON.stringify(un.body));
    assert.equal((await k.post(`/test/approvals/${un.body.ticket.approvalId}/approve`, { userId: owner.user.id })).status, 200);
    assert.equal(((await A.get(`/files/${otherFile}/info`, staff)).body.fields as { plugin: string }[]).some((p) => p.plugin === "tagger"), false);
    const res = await k.post("/test/plugins/install", { bundle: tagger() });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal((await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id })).status, 200);
    assert.deepEqual((await run("tagger", "mine", { fileId: otherFile })).body.result, {});
    assert.deepEqual(await ids("?f.tagger.tags=glass"), []);
  });

  test("deleting a file deletes its field values", async () => {
    assert.equal((await A.post(`/files/${fileId}/delete`, {}, owner)).status, 200);
    assert.deepEqual(await ids("?f.tagger.tags=red"), []);
    const m = (await A.get("/mounts/media", staff)).body;
    assert.deepEqual(m.filters.find((f: { field: string }) => f.field === "tags").values, [], "no tag in use");
  });
});

// The shell against a small client: Media's filters, a file's plugin fields
// and actions, and People's filters and row actions, each marked as the
// plugin's.
const FID = "11111111-1111-4111-8111-111111111111";
const OWNER = { id: "u1", role: "owner", email: "o@example.com", name: "Owner" } as never;
const STAFF = { id: "u2", role: "staff", email: "s@example.com", name: "Staff" } as never;
const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const has = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;
const mediaFile = (id: string, name: string): MediaFile => ({ id, name, contentType: "image/png", size: 1000, previewUrl: `/api/files/${id}`, publicPath: `/_os/m/${id}/${name}`, source: "upload", plugin: null, sourceUrl: null, addedBy: "u1", addedAt: "2026-12-12T00:00:00Z", public: false });
const CAPTION: MountAction = { plugin: "tagger", displayName: "Tagger", name: "caption", title: "Caption", roles: ["owner", "marketer"], input: [{ name: "text", title: "Caption", type: "text", required: true }] };
const ROTATE: MountAction = { plugin: "tagger", displayName: "Tagger", name: "rotate", title: "Rotate" };
const NOTE: MountAction = { plugin: "tagger", displayName: "Tagger", name: "note", title: "Note", input: [{ name: "word", title: "Word", type: "choice", options: ["hi", "bye"] }] };

function shellClient() {
  const calls: { name: string; args: unknown[] }[] = [];
  const log = (name: string, value: (...a: any[]) => unknown) => (...args: unknown[]) => (calls.push({ name, args }), Promise.resolve(value(...args)));
  const client = {
    listFiles: log("listFiles", () => ({ files: [mediaFile(FID, "door.png")], next: null })),
    fileInfo: log("fileInfo", (id: string) => ({
      file: mediaFile(id, "door.png"),
      uses: { pages: [], things: [], inUse: null },
      fields: [{ plugin: "tagger", displayName: "Tagger", fields: [{ name: "alt", title: "Alt text", type: "text", value: "A door" }, { name: "kind", title: "Kind", type: "choice", options: ["photo", "logo"], value: null }, { name: "tags", title: "Tags", type: "tags", value: ["red", "door"] }] }],
    })),
    mediaMounts: log("mediaMounts", () => ({ filters: [{ plugin: "tagger", displayName: "Tagger", field: "kind", title: "Kind", values: ["photo", "logo"] }], actions: [CAPTION, ROTATE] })),
    setFileFields: log("setFileFields", () => ({})),
    runAction: log("runAction", () => "Done."),
    findContacts: log("findContacts", () => [{ id: "c1", name: { kind: "untrusted_text", text: "Ann" }, email: "ann@example.com", phone: null, updatedAt: "2026-12-12T00:00:00Z" }]),
    contactMounts: log("contactMounts", () => ({ filters: { tags: ["vip"], fields: [{ plugin: "tagger", displayName: "Tagger", field: "level", title: "Level", values: ["gold"] }] }, actions: [NOTE] })),
  } as unknown as KernelClient;
  return { client, calls };
}

describe("the shell (issue #295)", () => {
  test("Media: a plugin's choice field is a filter marked as the plugin's, and choosing it asks the kernel", async () => {
    const { client, calls } = shellClient();
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    const page = await view.render(STAFF);
    const select = byId(page, "media-filter-tagger-kind");
    assert.deepEqual(findAll(select, (e) => e.tag === "option").map(textContent), ["Any", "photo", "logo"]);
    assert.match(textContent(page), /\(The plugin Tagger\)/);
    view.setFilter("tagger.kind", "photo");
    await view.render(STAFF);
    assert.deepEqual((calls.filter((c) => c.name === "listFiles").at(-1)!.args[0] as { fields: unknown }).fields, { "tagger.kind": "photo" });
  });

  test("Media: a file's details show the plugin's fields under its name; an Owner saves them, Staff only reads", async () => {
    const { client, calls } = shellClient();
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    const page = await view.render(OWNER, FID);
    const part = byId(page, "media-plugin-tagger");
    assert.match(textContent(part), /^From the plugin Tagger/);
    assert.ok(has(part, "media-fields-tagger") && has(part, "media-fields-save-tagger"));
    await view.saveFields(FID, "tagger", (await client.fileInfo(FID)).fields![0].fields, { "f:alt": "A red door", "f:kind": "logo", "f:tags": "red, door, red ," });
    assert.deepEqual(calls.find((c) => c.name === "setFileFields")!.args, [FID, "tagger", { alt: "A red door", kind: "logo", tags: ["red", "door"] }]);
    const staff = new MediaView({ client, onChange() {}, navigate() {} });
    const read = byId(await staff.render(STAFF, FID), "media-plugin-tagger");
    assert.equal(findAll(read, (e) => e.tag === "form").length, 0);
    assert.match(textContent(read), /Alt textA doorKindNoneTagsred, door/);
  });

  test("Media: actions show on the details and in each tile's menu for the roles they allow; one with input opens a dialog and runs with { fileId, ...input }", async () => {
    const { client, calls } = shellClient();
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    const page = await view.render(OWNER, FID);
    assert.ok(has(page, `media-tile-${FID}-more`), "a menu beside the tile's link");
    const inLink = findAll(page, (e) => e.tag === "a" && findAll(e, (x) => x.attrs.id === `media-tile-${FID}-more`).length > 0);
    assert.equal(inLink.length, 0, "the menu is not inside the link");
    assert.match(textContent(byId(page, `media-tile-${FID}-act-tagger-caption`)), /Caption…\s*\(The plugin Tagger\)/);
    assert.ok(has(page, "media-detail-act-tagger-caption") && has(page, "media-detail-act-tagger-rotate"));
    // Staff: only the action open to every role.
    const staff = await new MediaView({ client, onChange() {}, navigate() {} }).render(STAFF, FID);
    assert.ok(!has(staff, "media-detail-act-tagger-caption") && has(staff, "media-detail-act-tagger-rotate"));
    // The dialog, then the run.
    view.actions.dialog.open({ key: `detail:${FID}`, base: { fileId: FID }, ids: "media-detail" }, "tagger", CAPTION, { fileId: FID }, "media-detail-act-tagger-caption");
    assert.ok(view.actions.dialogNode());
    await view.actions.submitDialog({ "f:text": "Front door" });
    assert.deepEqual(calls.find((c) => c.name === "runAction")!.args, ["tagger", "caption", { fileId: FID, text: "Front door" }]);
    assert.equal(textContent(byId(await view.render(OWNER, FID), "media-detail-result")), "Done.");
    // Without input it runs at once; the answer shows by the tile, and the
    // grid and filters are read again (the action may change fields).
    const lists = calls.filter((c) => c.name === "listFiles").length;
    await view.actions.run(ROTATE, { key: `tile:${FID}`, base: { fileId: FID }, ids: `media-tile-${FID}` });
    assert.deepEqual(calls.filter((c) => c.name === "runAction").at(-1)!.args, ["tagger", "rotate", { fileId: FID }]);
    assert.equal(textContent(byId(await view.render(OWNER, FID), `media-tile-${FID}-result`)), "Done.");
    assert.ok(calls.filter((c) => c.name === "listFiles").length > lists);
  });

  test("Media: a chosen filter is the only selected option", async () => {
    const { client } = shellClient();
    const view = new MediaView({ client, onChange() {}, navigate() {} });
    view.setFilter("tagger.kind", "photo");
    const options = findAll(byId(await view.render(STAFF), "media-filter-tagger-kind"), (e) => e.tag === "option");
    assert.deepEqual(options.map((o) => "selected" in o.attrs), [false, true, false]);
  });

  test("a contact's page lists the plugins' contact actions under their names", async () => {
    const { client } = shellClient();
    const c = { id: "c1", name: { kind: "untrusted_text", text: "Ann" }, email: "ann@example.com", phone: null, updatedAt: "2026-12-12T00:00:00Z", fields: [] };
    Object.assign(client, { getContact: async () => c, getContactConsent: async () => Promise.reject(new Error("not here")) });
    const page = await new ContactView({ client, onChange() {} }).render(STAFF, "c1");
    const part = byId(page, "contact-plugin-actions");
    assert.match(textContent(part), /From the plugin Tagger/);
    assert.ok(has(part, "contact-plugin-act-tagger-note"));
  });

  test("the install card lists the file details and where the plugin adds actions", () => {
    const card = bundleView(null, tagger());
    assert.match(textContent(byId(card, "consent-file-fields")), /Details it keeps on your files.*Alt text: text.*Kind: one of photo, logo.*Tags: a list of tags/);
    assert.match(textContent(byId(card, "consent-mounts")), /On each file in Media: caption.*On each contact: note/);
  });

  test("People: tag and plugin field filters, and a row menu of the plugin's actions run with { contactId }", async () => {
    const { client, calls } = shellClient();
    const view = new ContactsView({ client, onChange() {} }, { body: async () => null, reset() {} });
    const page = await view.render(STAFF);
    assert.ok(has(page, "contacts-filter-tag") && has(page, "contacts-filter-tagger-level"));
    assert.match(textContent(byId(page, "contacts-filters")), /\(The plugin Tagger\)/);
    assert.match(textContent(byId(page, "contact-row-c1-act-tagger-note")), /Note…\s*\(The plugin Tagger\)/);
    await view.setFilter("tag", "vip");
    await view.setFilter("tagger.level", "gold");
    assert.deepEqual(calls.filter((c) => c.name === "findContacts").at(-1)!.args, ["", { tag: "vip", fields: { "tagger.level": "gold" } }]);
    view.actions.dialog.open({ key: "row:c1", base: { contactId: "c1" }, ids: "contact-row-c1" }, "tagger", NOTE, { contactId: "c1" }, "contact-row-c1-act-tagger-note");
    await view.actions.submitDialog({ "f:word": "hi" });
    assert.deepEqual(calls.find((c) => c.name === "runAction")!.args, ["tagger", "note", { contactId: "c1", word: "hi" }]);
  });
});
