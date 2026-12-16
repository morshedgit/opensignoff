// Issue #296 (docs/kernel.md section 28): experience frames. A test plugin
// adds a Gallery view mode to Media and a Notes panel to contacts. The
// kernel serves each frame's code under a CSP with `sandbox allow-scripts`
// and no network, and answers the frame's calls only as the plugin's scopes
// and the signed-in person's role allow, writing each to the plugin log.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { CallWindow, EXPERIENCE_BOOTSTRAP, experienceResponse } from "../worker/kernel/experience.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
const OPEN = { type: "object", additionalProperties: false, properties: {} };

const GALLERY_JS = `(async function () {
  var ctx = await opensignoff.ready();
  var r = await opensignoff.call("MEDIA.list", [{ type: "image", limit: 50 }]);
  r.files.forEach(function (f) {
    var img = document.createElement("img");
    img.src = f.previewUrl;
    img.alt = "";
    img.addEventListener("click", function () { opensignoff.open({ file: f.id }); });
    document.body.appendChild(img);
  });
})();
`;
const NOTES_JS = `opensignoff.ready().then(function (ctx) {
  return opensignoff.call("CRM.getContact", [ctx.id]);
}).then(function (c) {
  var p = document.createElement("p");
  p.textContent = "Notes for " + (c && c.name ? c.name.text : "someone");
  document.body.appendChild(p);
});
`;

function gallery(o: { scopes?: string[]; galleryJs?: string; extra?: Bundle; experiences?: unknown[] } = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "gallery",
      displayName: "Gallery",
      version: "1.0.0",
      description: "A gallery of the workspace's images.",
      author: { name: "morshedgit" },
      scopes: o.scopes ?? ["media.read", "crm.contacts.read"],
      actions: [
        { name: "count", kind: "query", description: "How many images the gallery shows.", inputSchema: OPEN },
        { name: "forget", kind: "command", description: "Forgets the gallery's order.", roles: ["owner"], inputSchema: OPEN },
        { name: "hidden", kind: "query", description: "Not offered to the frame.", inputSchema: OPEN },
      ],
      experiences: o.experiences ?? [
        { id: "gallery", title: "Gallery", description: "The images as a grid with a lightbox.", mount: "media.view", actions: ["count", "forget"] },
        { id: "notes", title: "Notes", mount: "contact.panel" },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": `export default { actions: {
      async count() { return { images: 3 }; },
      async forget() { return { forgotten: true }; },
      async hidden() { return { secret: true }; },
    } };`,
    "experiences/gallery.js": o.galleryJs ?? GALLERY_JS,
    "experiences/notes.js": NOTES_JS,
    ...(o.extra ?? {}),
  };
}

// A plugin with a contact panel and no media.read.
function nomedia(): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "nomedia",
      displayName: "No media",
      version: "1.0.0",
      description: "A contact panel.",
      author: { name: "morshedgit" },
      scopes: ["crm.contacts.read"],
      actions: [{ name: "ping", kind: "query", description: "Answers.", inputSchema: OPEN }],
      experiences: [{ id: "card", title: "Card", mount: "contact.panel" }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": `export default { actions: { async ping() { return { ok: true }; } } };`,
    "experiences/card.js": `opensignoff.ready();`,
  };
}

// Issue #325: a contact panel that reads the plugin's own contact fields
// (the read half of crm.fields.write), and holds approvals.request, which
// gives a frame nothing.
function keeper(): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "keeper",
      displayName: "Keeper",
      version: "1.0.0",
      description: "Keeps a tier on contacts.",
      author: { name: "morshedgit" },
      scopes: ["crm.contacts.read", "crm.fields.write", "approvals.request"],
      contactFields: [{ name: "tier", title: "Tier", type: "text" }],
      actions: [{ name: "keep", kind: "command", description: "Keeps a tier.", inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } } }],
      experiences: [{ id: "tier", title: "Tier", mount: "contact.panel" }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": `export default { actions: { async keep(input: any, ctx: any) { return ctx.env.CRM.setContactFields(input.id, { tier: "gold" }); } } };`,
    "experiences/tier.js": `opensignoff.ready();`,
  };
}

// Issue #325: a file panel that reads the plugin's own file fields (the
// read half of media.fields), and a read-only View (a kind's list.empty)
// that tries the write halves of crm.fields.write and media.fields.
const NONE = { type: "object", additionalProperties: false, properties: {} };
function sealed(): Bundle {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "sealed",
      displayName: "Sealed",
      version: "1.0.0",
      description: "Keeps alt text on files and a tier on contacts.",
      author: { name: "morshedgit" },
      scopes: ["store.write", "crm.contacts.read", "crm.fields.write", "media.read", "media.fields"],
      contactFields: [{ name: "tier", title: "Tier", type: "text" }],
      media: { fields: [{ name: "alt", title: "Alt text", type: "text" }] },
      store: { kinds: [{ name: "box", title: "Box", plural: "Boxes", fields: [{ name: "topic", title: "Topic", type: "text" }], list: { empty: "probe" } }] },
      actions: [
        { name: "keepAlt", kind: "command", description: "Keeps alt text.", inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } } },
        { name: "probe", kind: "query", description: "Tries every field method.", inputSchema: NONE },
      ],
      experiences: [{ id: "alt", title: "Alt", mount: "file.panel" }],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "views", title: "Views", components: [{ type: "View", id: "probe", title: "Probe", source: "probe" }] }] }),
    "worker.ts": `const tryIt = (p: Promise<unknown>) => p.then(() => "ran", (e: any) => String(e?.message ?? e));
export default { actions: {
  async keepAlt(input: any, ctx: any) { return ctx.env.MEDIA.setFileFields(input.id, { alt: "Shop front" }); },
  async probe(_i: unknown, ctx: any) {
    const lines = [
      "setContactFields: " + (await tryIt(ctx.env.CRM.setContactFields("c-1", { tier: "x" }))),
      "setFileFields: " + (await tryIt(ctx.env.MEDIA.setFileFields("f-1", { alt: "x" }))),
      "getContactFields: " + (await tryIt(ctx.env.CRM.getContactFields("c-1"))),
      "getFileFields: " + (await tryIt(ctx.env.MEDIA.getFileFields("f-1"))),
    ];
    return { html: "<pre>" + lines.join("\\n") + "</pre>" };
  },
} };`,
    "experiences/alt.js": `opensignoff.ready();`,
  };
}

const codes = (r: ReturnType<typeof validateBundle>) => r.errors.map((e) => e.code);

describe("the validator", () => {
  test("accepts a bundle with experiences and its code files", () => {
    const r = validateBundle(gallery());
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
  });
  test("each experience needs its file, and each file an experience", () => {
    const missing = gallery();
    delete missing["experiences/notes.js"];
    assert.ok(codes(validateBundle(missing)).includes("experience.file"));
    assert.ok(codes(validateBundle(gallery({ extra: { "experiences/stray.js": "1;" } }))).includes("experience.file"));
    assert.ok(codes(validateBundle(gallery({ extra: { "experiences/Bad-name.js": "1;" } }))).includes("experience.file"));
    assert.ok(codes(validateBundle(gallery({ extra: { "experiences/x.ts": "1;" } }))).includes("experience.file"));
  });
  test("code that could end the kernel's <script> is refused", () => {
    for (const s of ['var a = "</script>";', "var b = 1; <!-- x"]) {
      assert.ok(codes(validateBundle(gallery({ galleryJs: s }))).includes("experience.script-break"), s);
    }
  });
  test("a mount needs its read scope, and a kind where it is about a kind", () => {
    assert.ok(codes(validateBundle(gallery({ scopes: ["crm.contacts.read"] }))).includes("manifest.scope-missing"));
    const kindless = gallery({ experiences: [{ id: "gallery", title: "Board", mount: "kind.view" }], extra: {} });
    delete kindless["experiences/notes.js"];
    assert.ok(codes(validateBundle(kindless)).includes("manifest.experience"));
    const stray = gallery({ experiences: [{ id: "gallery", title: "G", mount: "media.view", kind: "x" }, { id: "notes", title: "N", mount: "contact.panel", actions: ["nope"] }] });
    assert.equal(codes(validateBundle(stray)).filter((c) => c === "manifest.experience").length, 2);
  });
  test("warns on password and card fields in the code", () => {
    const r = validateBundle(gallery({ galleryJs: 'var i = document.createElement("input"); i.type = "password"; i.autocomplete = "cc-number";' }));
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 1);
    assert.equal(r.warnings[0].code, "experience.sensitive-input");
    assert.match(r.warnings[0].message, /may not ask for passwords, keys or payment details/);
  });
});

test("code with CRLF is served and hashed with LF, as the browser's parser hashes it", async () => {
  const r = (await experienceResponse({ origin: "https://admin.example.com", code: "var a = 1;\r\nvar b = 2;\rvar c = 3;\n", style: "", root: "<html>" }))!;
  const lf = "var a = 1;\nvar b = 2;\nvar c = 3;\n";
  assert.ok((await r.text()).includes(`<script>${lf}</script>`));
  assert.ok(r.headers.get("content-security-policy")!.includes(`'sha256-${createHash("sha256").update(lf).digest("base64")}'`));
  assert.equal(await experienceResponse({ origin: "https://admin.example.com", code: "x\u0000", style: "", root: "<html>" }), null);
  assert.ok(codes(validateBundle(gallery({ galleryJs: "var s = '\u0000';" }))).includes("experience.script-break"));
});

test("the call budget counts per key and frees up after its window", () => {
  const w = new CallWindow(3, 1000);
  assert.deepEqual([1, 2, 3, 4].map(() => w.admit("a", 0)), [true, true, true, false]);
  assert.equal(w.admit("b", 0), true);
  assert.equal(w.admit("a", 1001), true);
});

describe("on a kernel", () => {
  let k: Started;
  let A: ReturnType<typeof api>;
  let owner: Session;
  let staff: Session;
  let fileId: string;
  let contactId: string;

  before(async () => {
    k = await startKernel();
    A = api(k);
    owner = await A.setup();
    staff = await A.addUser(owner, "staff", "staff@example.test");
    for (const b of [gallery(), nomedia(), keeper(), sealed()]) {
      const res = await k.post("/test/plugins/install", { bundle: b });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    }
    const up = await A.upload(owner, PNG, "Shop front.png", "image/png");
    assert.equal(up.status, 201, JSON.stringify(up.body));
    fileId = up.body.id ?? up.body.file?.id;
    const c = await A.post("/contacts", { name: "Ann Example", email: "ann@example.com" }, owner);
    assert.ok(c.status === 200 || c.status === 201, JSON.stringify(c.body));
    contactId = c.body.contact?.id ?? c.body.id;
  });
  after(async () => {
    await k?.stop();
  });

  const call = (who: Session, plugin: string, experience: string, body: Record<string, unknown>) => A.post(`/plugins/${plugin}/experiences/${experience}/call`, body, who);

  test("the app learns every experience and where it mounts", async () => {
    const r = await A.get("/experiences", staff);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.experiences.map((e: { plugin: string; id: string; mount: string }) => `${e.plugin}/${e.id}@${e.mount}`).sort(),
      ["gallery/gallery@media.view", "gallery/notes@contact.panel", "keeper/tier@contact.panel", "nomedia/card@contact.panel", "sealed/alt@file.panel"],
    );
  });

  test("the frame is sandboxed with scripts only, and its CSP allows no network", async () => {
    const r = await k.request("GET", "/api/plugins/gallery/experiences/gallery/frame?mode=dark", { headers: { cookie: staff.cookie } });
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") ?? "";
    const parts = new Map(csp.split(";").map((p) => p.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(" ")]));
    // Opened on its own, the document is still sandboxed: an opaque origin,
    // no same-origin access, no forms, popups, top navigation or downloads.
    assert.equal(parts.get("sandbox"), "allow-scripts");
    assert.doesNotMatch(csp, /allow-same-origin|allow-forms|allow-popups|allow-top-navigation|allow-downloads|allow-modals/);
    assert.equal(parts.get("default-src"), "'none'");
    // fetch, XHR, WebSocket and beacons are connect-src: none.
    assert.equal(parts.get("connect-src"), "'none'");
    assert.equal(parts.get("img-src"), `data: blob: ${k.url.origin}/api/files/`);
    for (const d of ["frame-src", "child-src", "worker-src", "object-src", "form-action", "base-uri"]) assert.equal(parts.get(d), "'none'", d);
    assert.equal(parts.get("frame-ancestors"), "'self'");
    assert.equal(parts.get("style-src"), "'unsafe-inline'");
    // Exactly two scripts may run: the kernel's bootstrap and the code as
    // the bundle holds it.
    const hash = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
    assert.equal(parts.get("script-src"), `${hash(EXPERIENCE_BOOTSTRAP)} ${hash(GALLERY_JS)}`);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    const pp = r.headers.get("permissions-policy") ?? "";
    for (const f of ["camera", "payment", "fullscreen", "autoplay", "web-share", "storage-access", "local-fonts", "window-management", "publickey-credentials-create", "otp-credentials"]) assert.ok(pp.includes(`${f}=()`), f);
    // A CSP blocks requests, not name lookups: none ahead of time, and the
    // bootstrap takes out hints and refreshes.
    assert.equal(r.headers.get("x-dns-prefetch-control"), "off");
    assert.match(EXPERIENCE_BOOTSTRAP, /MutationObserver/);
    assert.match(EXPERIENCE_BOOTSTRAP, /preconnect\|prefetch\|preload\|modulepreload\|dns-prefetch\|prerender/);
    assert.equal(r.headers.get("set-cookie"), null);
    const html = String(r.body);
    assert.ok(html.includes(`<script>${GALLERY_JS}</script>`));
    assert.ok(html.includes(`<script>${EXPERIENCE_BOOTSTRAP}</script>`));
    assert.match(html, /^<!DOCTYPE html><html data-mode="dark">/);
    // No session, no frame; no such experience, no frame.
    assert.equal((await k.request("GET", "/api/plugins/gallery/experiences/gallery/frame")).status, 401);
    assert.equal((await A.get("/plugins/gallery/experiences/nope/frame", owner)).status, 404);
  });

  test("a read runs with the plugin's scopes, and a media preview is signed for the frame", async () => {
    const r = await call(staff, "gallery", "gallery", { op: "MEDIA.list", args: [{ type: "image" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const f = r.body.result.files.find((x: { id: string }) => x.id === fileId);
    assert.ok(f, JSON.stringify(r.body));
    assert.match(f.previewUrl, new RegExp(`^/api/files/${fileId}\\?exp=\\d+&sig=`));
    // The signed address loads without a cookie, as it must in the frame.
    assert.equal((await k.request("GET", f.previewUrl)).status, 200);
    const c = await call(staff, "gallery", "notes", { op: "CRM.getContact", args: [contactId] });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.result.name.text, "Ann Example");
  });

  test("a read outside the plugin's scopes is refused at the server", async () => {
    const r = await call(owner, "nomedia", "card", { op: "MEDIA.list", args: [] });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "experience.scope");
    const s = await call(owner, "nomedia", "card", { op: "STORE.list", args: ["x.y"] });
    assert.equal(s.body.error.code, "experience.scope");
  });

  test("the read half of crm.fields.write works in a frame; approvals and field writes do not exist there (issue #325)", async () => {
    const kept = await k.post("/test/plugins/keeper/actions/keep", { input: { id: contactId } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const r = await call(staff, "keeper", "tier", { op: "CRM.getContactFields", args: [contactId] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.result, { tier: "gold" });
    // The plugin holds crm.fields.write, approvals.request and
    // crm.contacts.read, but no timeline, media, store or gate scope.
    for (const op of ["CRM.getHistory", "MEDIA.getFileFields", "STORE.list", "GATE.status"]) {
      const no = await call(owner, "keeper", "tier", { op, args: [contactId] });
      assert.equal(no.status, 403, op);
      assert.equal(no.body.error.code, "experience.scope", op);
    }
    for (const op of ["APPROVALS.list", "APPROVALS.request", "CRM.setContactFields"]) assert.equal((await call(owner, "keeper", "tier", { op, args: [] })).status, 400, op);
  });

  test("the read half of media.fields works in a frame (issue #325)", async () => {
    const kept = await k.post("/test/plugins/sealed/actions/keepAlt", { input: { id: fileId } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const r = await call(staff, "sealed", "alt", { op: "MEDIA.getFileFields", args: [fileId] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.result, { alt: "Shop front" });
    for (const op of ["MEDIA.setFileFields", "CRM.setContactFields"]) assert.equal((await call(owner, "sealed", "alt", { op, args: [fileId, { alt: "x" }] })).status, 400, op);
  });

  test("a read-only View gets the read halves only: the field writes are not granted (issue #325)", async () => {
    const r = await A.get("/plugins/sealed/views/probe", owner);
    assert.equal(r.status, 200, String(r.body));
    const body = String(r.body);
    assert.match(body, /setContactFields: CRM\.setContactFields is not granted to plugin sealed/);
    assert.match(body, /setFileFields: MEDIA\.setFileFields is not granted to plugin sealed/);
    assert.doesNotMatch(body, /getContactFields: [^\n]*not granted/);
    assert.doesNotMatch(body, /getFileFields: [^\n]*not granted/);
  });

  test("only the allow-listed calls exist", async () => {
    for (const op of ["CRM.upsertContact", "GATE.send", "HTTP.get", "MEDIA.import", "STORE.save", "toString"]) {
      const r = await call(owner, "gallery", "gallery", { op, args: [] });
      assert.equal(r.status, 400, op);
    }
    // An action is named as in a manifest, nothing longer or stranger.
    for (const action of ["x".repeat(200), "../count", 3]) assert.equal((await call(owner, "gallery", "gallery", { action, input: {} })).status, 400);
  });

  test("an action runs only when the experience lists it and the person's role may run it", async () => {
    const ok = await call(staff, "gallery", "gallery", { action: "count", input: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.result, { images: 3 });
    // Owners only: refused for staff at the server, whatever the app sends.
    const staffForget = await call(staff, "gallery", "gallery", { action: "forget", input: {} });
    assert.equal(staffForget.status, 403, JSON.stringify(staffForget.body));
    assert.equal(staffForget.body.error.code, "action.forbidden");
    const ownerForget = await call(owner, "gallery", "gallery", { action: "forget", input: {} });
    assert.equal(ownerForget.status, 200, JSON.stringify(ownerForget.body));
    // Not listed for this experience, or for any.
    assert.equal((await call(owner, "gallery", "gallery", { action: "hidden", input: {} })).body.error.code, "experience.action");
    assert.equal((await call(owner, "gallery", "notes", { action: "count", input: {} })).body.error.code, "experience.action");
    assert.equal((await call(owner, "gallery", "nope", { op: "MEDIA.list", args: [] })).status, 404);
    // No session: nothing.
    assert.equal((await k.request("POST", "/api/plugins/gallery/experiences/gallery/call", { body: { op: "MEDIA.list", args: [] }, headers: { "content-type": "application/json", origin: k.url.origin } })).status, 401);
  });

  test("refused calls use up the budget too, so they cannot flood the log", async () => {
    // nomedia's card: every MEDIA.list is refused for scope.
    let last = 0;
    for (let i = 0; i < 121; i++) last = (await call(staff, "nomedia", "card", { op: "MEDIA.list", args: [] })).status;
    assert.equal(last, 429);
    // Unknown experiences share one budget: a new name is no way around it.
    assert.equal((await call(staff, "nomedia", "made-up", { op: "MEDIA.list", args: [] })).status, 404);
  });

  test("every call is in the plugin log, and so is a frame the app gave up on", async () => {
    const failed = await A.post("/plugins/gallery/experiences/gallery/failed", { reason: "crash", message: "TypeError: x is undefined" }, staff);
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal((await A.post("/plugins/gallery/experiences/gallery/failed", { reason: "bored" }, staff)).status, 400);
    const log = await A.get("/plugins/gallery/log", owner);
    assert.equal(log.status, 200, JSON.stringify(log.body));
    const lines = log.body.log as { kind: string; message: string; data: { experience?: string; reason?: string; message?: string } }[];
    assert.ok(lines.some((l) => l.kind === "experience.call" && /MEDIA\.list/.test(l.message)), JSON.stringify(lines));
    assert.ok(lines.some((l) => l.kind === "experience.refused" && /forget/.test(l.message)));
    const f = lines.find((l) => l.kind === "experience.failed");
    assert.ok(f);
    assert.match(f.message, /gallery \(a view of Media\) stopped with an error, so the app showed its own screen/);
    assert.equal(f.data.message, "TypeError: x is undefined");
  });
});
