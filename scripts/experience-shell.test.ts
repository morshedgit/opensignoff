// Issue #296 (docs/shell.md section 3h): experience frames in the app. The
// frame is the one frame with scripts (`sandbox="allow-scripts"`, nothing
// more); the strip naming the plugin is always drawn outside it; the
// channel answers only that frame's own window with that frame's token and
// forwards every call to the kernel; and a frame that crashes, never
// starts, stops answering or navigates falls back to the core screen.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bundleView } from "../src/shell/approvals.ts";
import { validateBundle, validateUpgrade } from "../contract/v0/validate.ts";
import { httpClient, type ExperienceInfo, type KernelClient, type WorkspaceUser } from "../src/shell/client.ts";
import { frameHooks, toDom } from "../src/shell/dom.ts";
import { experienceBlock, Experiences, ExperienceHost, FRAME_CALLS, LOAD_MS, PING_MS, viewMemory, type FrameElement, type FrameSpec, type Timers } from "../src/shell/experience.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { experienceFrame, findAll, previewFrame, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { createFakeKernel } from "./fixtures/fake-kernel.ts";

const GALLERY: ExperienceInfo = { plugin: "gallery", displayName: "Gallery", id: "gallery", title: "Gallery", mount: "media.view" };
const NOTES: ExperienceInfo = { plugin: "gallery", displayName: "Gallery", id: "notes", title: "Notes", mount: "contact.panel" };
const ME: WorkspaceUser = { id: "u-staff", role: "staff", email: "staff@example.test" } as unknown as WorkspaceUser;

// Timers by hand: `run(ms)` moves the clock and fires what is due.
function clock() {
  let now = 0;
  let n = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set: (fn, ms) => (due.set(++n, { at: now + ms, fn }), n),
    clear: (h) => void due.delete(h as number),
    now: () => now,
  };
  const run = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = [...due.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      due.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = until;
  };
  return { timers, run };
}

// A frame's element and window: what the app posts to it is kept.
function fakeFrame() {
  const posted: Record<string, unknown>[] = [];
  const win = { postMessage: (m: Record<string, unknown>, target: string) => (assert.equal(target, "*"), posted.push(m)) };
  const listeners = new Map<string, (() => void)[]>();
  const el: FrameElement & { load(): void; connected: boolean } = {
    contentWindow: win,
    connected: true,
    get isConnected() {
      return this.connected;
    },
    style: { height: "" },
    addEventListener: (t, fn) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    load: () => (listeners.get("load") ?? []).forEach((f) => f()),
  };
  return { el, win, posted };
}

function setup(call: (plugin: string, id: string, body: Record<string, unknown>) => Promise<unknown> = async () => ({ ok: 1 })) {
  const { timers, run } = clock();
  const failed: [string, string, string, string][] = [];
  const calls: [string, string, Record<string, unknown>][] = [];
  const went: string[] = [];
  let changes = 0;
  const host = new ExperienceHost({
    client: {
      experienceCall: async (p, i, b) => (calls.push([p, i, b]), call(p, i, b)),
      experienceFailed: async (p, i, r, m) => void failed.push([p, i, r, m]),
    },
    navigate: (h) => void went.push(h),
    changed: () => void changes++,
    timers,
    token: () => "tok-1",
  });
  const spec: FrameSpec = { info: NOTES, role: "staff", target: "c-1" };
  const key = host.register(spec);
  const f = fakeFrame();
  host.attach(f.el, key);
  f.el.load();
  const from = (data: unknown, source: unknown = f.win, origin = "null") => host.onMessage({ source, origin, data });
  return { host, spec, f, from, run, failed, calls, went, changes: () => changes };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("the frame node", () => {
  test("only the kernel's experience address, with scripts and nothing else", () => {
    const n = experienceFrame("gallery", "gallery", "x1", "Gallery", "experience-frame");
    assert.equal(n.attrs.src, "/api/plugins/gallery/experiences/gallery/frame");
    assert.equal(n.attrs.sandbox, "allow-scripts");
    assert.throws(() => experienceFrame("../x", "gallery", "x1", "t", "c"));
    assert.throws(() => experienceFrame("gallery", "a/../b", "x1", "t", "c"));
    // A View's frame keeps its empty sandbox.
    assert.equal(previewFrame("/api/plugins/gallery/views/card", "t", "c").attrs.sandbox, "");
  });

  test("the DOM applier sets exactly allow-scripts before the address and hands the element to the channel", () => {
    const set: [string, string][] = [];
    const el = { setAttribute: (n: string, v: string) => void set.push([n, v]) };
    const doc = { createElement: () => el, createTextNode: (t: string) => ({ text: t }), documentElement: { getAttribute: () => "dark" } } as unknown as Document;
    let handed: [unknown, string] | null = null;
    frameHooks.experience = (e, key) => {
      handed = [e, key];
      // The channel has the element before the frame loads anything.
      assert.ok(!set.some(([n]) => n === "src"));
    };
    try {
      // Whatever sandbox a node claims, the element gets allow-scripts only.
      const forged = { kind: "el", tag: "iframe", attrs: { src: "/api/plugins/gallery/experiences/gallery/frame", sandbox: "allow-scripts allow-same-origin allow-top-navigation", "data-experience": "x7", onload: "x" }, on: {}, children: [] } as unknown as VNode;
      toDom(forged, doc);
      assert.deepEqual(set.filter(([n]) => n === "sandbox"), [["sandbox", "allow-scripts"]]);
      assert.equal(set[0][0], "sandbox");
      assert.deepEqual(set.at(-1), ["src", "/api/plugins/gallery/experiences/gallery/frame?mode=dark"]);
      assert.ok(!set.some(([n]) => n === "onload"));
      assert.deepEqual(handed, [el, "x7"]);
      // No channel key, no frame.
      const keyless = { kind: "el", tag: "iframe", attrs: { src: "/api/plugins/gallery/experiences/gallery/frame" }, on: {}, children: [] } as unknown as VNode;
      assert.deepEqual(toDom(keyless, doc), { text: "(frame not shown: no channel)" });
    } finally {
      delete frameHooks.experience;
    }
  });

  test("the strip naming the plugin is always drawn, outside the frame and before it", () => {
    const { host } = setup();
    const block = experienceBlock(host, { info: GALLERY, role: "owner" }) as VElement;
    const strip = block.children[0] as VElement;
    assert.equal(strip.attrs.class, "experience-strip");
    assert.match(textContent(strip), /^From the plugin Gallery \(gallery\)/);
    assert.equal(findAll(strip, (e) => e.tag === "iframe").length, 0);
    assert.equal((block.children[1] as VElement).tag, "iframe");
  });
});

describe("the channel", () => {
  test("connects on hello from the frame's own window, with a token and where the frame is", () => {
    const s = setup();
    s.from({ type: "hello" }, {}); // another window
    s.from({ type: "hello" }, s.f.win, "https://example.com"); // not an opaque origin
    assert.equal(s.f.posted.length, 0);
    s.from({ type: "hello" });
    assert.deepEqual(s.f.posted, [{ type: "init", token: "tok-1", context: { plugin: "gallery", experience: "notes", mount: "contact.panel", id: "c-1", role: "staff" } }]);
  });

  test("forwards calls with the frame's token to the kernel and answers the frame; drops the rest", async () => {
    const s = setup(async (_p, _i, b) => (b.op === "CRM.getContact" ? { name: { kind: "untrusted_text", text: "Ann" } } : Promise.reject(Object.assign(new Error("refused"), { status: 403 }))));
    s.from({ type: "hello" });
    s.from({ type: "call", seq: 1, op: "CRM.getContact", args: ["c-1"] }); // no token
    s.from({ type: "call", seq: 1, op: "CRM.getContact", args: ["c-1"], token: "guess" });
    await settle();
    assert.equal(s.calls.length, 0);
    s.from({ type: "call", seq: 2, op: "CRM.getContact", args: ["c-1"], token: "tok-1" });
    s.from({ type: "action", seq: 3, name: "forget", input: {}, token: "tok-1" });
    await settle();
    assert.deepEqual(s.calls, [
      ["gallery", "notes", { op: "CRM.getContact", args: ["c-1"] }],
      ["gallery", "notes", { action: "forget", input: {} }],
    ]);
    assert.deepEqual(s.f.posted.slice(1), [
      { type: "result", seq: 2, ok: true, value: { name: { kind: "untrusted_text", text: "Ann" } }, token: "tok-1" },
      { type: "result", seq: 3, ok: false, error: "refused", token: "tok-1" },
    ]);
  });

  test("limits a frame's calls before they reach the kernel", async () => {
    const s = setup(() => new Promise(() => {}));
    s.from({ type: "hello" });
    for (let i = 1; i <= FRAME_CALLS.inFlight + 2; i++) s.from({ type: "call", seq: i, op: "MEDIA.list", args: [], token: "tok-1" });
    await settle();
    assert.equal(s.calls.length, FRAME_CALLS.inFlight);
    assert.equal(s.f.posted.filter((m) => m.ok === false).length, 2);
  });

  test("opens only the app's own screens, and sizes the frame within bounds", () => {
    const s = setup();
    s.from({ type: "hello" });
    for (const target of [{ file: "0b7c3f2e-1d1a-4c2b-9a0e-3f5a6b7c8d9e" }, { contact: "c-2" }, { kind: "gallery.photo", id: "t-1" }, { file: "javascript:alert(1)" }, { href: "https://example.com" }, { kind: "x", id: "../../x" }]) s.from({ type: "open", target, token: "tok-1" });
    assert.deepEqual(s.went, ["#/media/0b7c3f2e-1d1a-4c2b-9a0e-3f5a6b7c8d9e", "#/contacts/c-2", "#/store/gallery.photo/t-1"]);
    s.from({ type: "resize", height: 99999, token: "tok-1" });
    assert.equal(s.f.el.style!.height, "4000px");
  });

  test("a crash falls back and is logged", () => {
    const s = setup();
    s.from({ type: "hello" });
    s.from({ type: "fail", message: "TypeError: x is undefined", token: "tok-1" });
    assert.deepEqual(s.failed, [["gallery", "notes", "crash", "TypeError: x is undefined"]]);
    assert.equal(s.host.failure(s.spec), "crash");
    assert.equal(s.changes(), 1);
    // Nothing more is answered.
    s.from({ type: "fail", message: "again", token: "tok-1" });
    assert.equal(s.failed.length, 1);
  });

  test("a frame that never says hello falls back after the load time", () => {
    const s = setup();
    s.run(LOAD_MS - 1);
    assert.equal(s.failed.length, 0);
    s.run(1);
    assert.deepEqual(s.failed.map((f) => f[2]), ["timeout"]);
  });

  test("a frame that stops answering pings falls back", () => {
    const s = setup();
    s.from({ type: "hello" });
    s.run(PING_MS);
    assert.equal(s.f.posted.at(-1)!.type, "ping");
    s.from({ type: "pong", token: "tok-1" });
    s.run(PING_MS);
    assert.equal(s.failed.length, 0);
    s.run(PING_MS);
    assert.deepEqual(s.failed.map((f) => f[2]), ["unresponsive"]);
  });

  test("a frame the page no longer shows is dropped quietly, never logged as failed", () => {
    const s = setup();
    s.f.el.connected = false; // the page was drawn again before it said hello
    s.run(LOAD_MS);
    assert.equal(s.failed.length, 0);
    assert.equal(s.changes(), 0);
    assert.equal(s.host.failure(s.spec), null);
  });

  test("a frame that loads a second document falls back", () => {
    const s = setup();
    s.from({ type: "hello" });
    s.f.el.load();
    assert.deepEqual(s.failed.map((f) => f[2]), ["navigated"]);
  });
});

describe("view modes and panels", () => {
  function screens(list: ExperienceInfo[]) {
    const store = new Map<string, string>();
    let changed = 0;
    const client = { experiences: async () => list, experienceCall: async () => null, experienceFailed: async () => {} } as unknown as KernelClient;
    const x = new Experiences({ client, navigate: () => {}, changed: () => void changed++, memory: viewMemory({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) }) });
    return { x, store, changed: () => changed };
  }
  const core = async () => ({ kind: "el", tag: "section", attrs: { id: "core" }, on: {}, children: [] }) as VNode;
  const byId = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id)[0];

  test("a gallery view mode on Media: a switcher, remembered per person, the strip with the frame", async () => {
    const s = screens([GALLERY, NOTES]);
    let page = await s.x.list(ME, "media", undefined, core);
    assert.ok(byId(page, "core"), "the standard view first");
    assert.ok(byId(page, "experience-modes"));
    await byId(page, "experience-mode-gallery-gallery").on.click!();
    assert.equal(s.store.get("opensignoff.view.u-staff.media"), "gallery/gallery");
    page = await s.x.list(ME, "media", undefined, core);
    assert.equal(byId(page, "core"), undefined);
    const frame = findAll(page, (e) => e.tag === "iframe")[0];
    assert.equal(frame.attrs.sandbox, "allow-scripts");
    assert.match(textContent(findAll(page, (e) => e.attrs.class === "experience-strip")[0]), /From the plugin Gallery/);
    // Another person still sees the standard view.
    assert.ok(byId(await s.x.list({ ...ME, id: "u-other" } as WorkspaceUser, "media", undefined, core), "core"));
    // The standard view is one press away.
    await byId(page, "experience-mode-core").on.click!();
    assert.ok(byId(await s.x.list(ME, "media", undefined, core), "core"));
  });

  test("a crashed view mode shows the standard view with a notice, and Try again brings it back", async () => {
    const s = screens([GALLERY]);
    s.store.set("opensignoff.view.u-staff.media", "gallery/gallery");
    const page = await s.x.list(ME, "media", undefined, core);
    const key = findAll(page, (e) => e.tag === "iframe")[0].attrs["data-experience"];
    const f = fakeFrame();
    s.x.host.attach(f.el, key);
    s.x.host.onMessage({ source: f.win, origin: "null", data: { type: "hello" } });
    s.x.host.onMessage({ source: f.win, origin: "null", data: { type: "fail", message: "boom", token: (f.posted[0] as { token: string }).token } });
    const after = await s.x.list(ME, "media", undefined, core);
    assert.ok(byId(after, "core"));
    assert.match(textContent(byId(after, "experience-failed")), /Gallery from the plugin Gallery stopped with an error, so the standard view is shown/);
    await byId(after, "experience-retry").on.click!();
    assert.equal(findAll(await s.x.list(ME, "media", undefined, core), (e) => e.tag === "iframe").length, 1);
  });

  test("a notes panel on contacts: Details first, the panel as a tab", async () => {
    const s = screens([GALLERY, NOTES]);
    let page = await s.x.detail(ME, "contact", undefined, "c-1", core);
    assert.ok(byId(page, "core"));
    assert.deepEqual(findAll(byId(page, "experience-tabs"), (e) => e.tag === "button").map(textContent), ["Details", "Notes"]);
    await byId(page, "experience-tab-gallery-notes").on.click!();
    page = await s.x.detail(ME, "contact", undefined, "c-1", core);
    assert.equal(byId(page, "core"), undefined);
    assert.equal(findAll(page, (e) => e.tag === "iframe").length, 1);
    assert.ok(findAll(page, (e) => e.attrs.class === "experience-strip").length === 1);
    // No panels on files: the core screen as it is.
    assert.ok(byId(await s.x.detail(ME, "file", undefined, "f-1", core), "core"));
  });

  // Issue #297: editors are tabs "Open with <title>"; a file editor only
  // for an Owner or a Marketer, who alone may save.
  test("editors: Open with, and a file editor never offered to Staff", async () => {
    const crop: ExperienceInfo = { plugin: "pix", displayName: "Pix", id: "crop", title: "Crop", mount: "file.editor" };
    const dedupe: ExperienceInfo = { plugin: "pix", displayName: "Pix", id: "dedupe", title: "Dedupe", mount: "contact.editor" };
    const s = screens([NOTES, crop, dedupe]);
    const tabs = async (who: WorkspaceUser, screen: "file" | "contact") => findAll(byId(await s.x.detail(who, screen, undefined, "x-1", core), "experience-tabs") ?? (core as never), (e) => e.tag === "button").map(textContent);
    assert.deepEqual(await tabs(ME, "contact"), ["Details", "Notes", "Open with Dedupe"]);
    assert.ok(byId(await s.x.detail(ME, "file", undefined, "f-1", core), "core"), "Staff: no file editor, the core screen as it is");
    const owner = { ...ME, role: "owner" } as WorkspaceUser;
    assert.deepEqual(await tabs(owner, "file"), ["Details", "Open with Crop"]);
  });

  test("a kind's view modes and panels are only that kind's", async () => {
    const board: ExperienceInfo = { plugin: "maps", displayName: "Maps", id: "map", title: "Map", mount: "kind.view", kind: "maps.place" };
    const info: ExperienceInfo = { plugin: "maps", displayName: "Maps", id: "near", title: "Nearby", mount: "thing.panel", kind: "maps.place" };
    const s = screens([board, info]);
    assert.ok(byId(await s.x.list(ME, "kind", "maps.place", core), "experience-mode-maps-map"));
    assert.equal(byId(await s.x.list(ME, "kind", "shop.order", core), "experience-modes"), undefined);
    assert.ok(byId(await s.x.detail(ME, "thing", "maps.place", "t-1", core), "experience-tab-maps-near"));
    assert.equal(byId(await s.x.detail(ME, "thing", "shop.order", "t-1", core), "experience-tabs"), undefined);
  });

  test("a kind's defaultPanel opens straight on the panel, keeps Details one click away, and falls back if it crashes", async () => {
    const flow: ExperienceInfo = { plugin: "auto", displayName: "Automations", id: "flowchart", title: "Flowchart", mount: "thing.panel", kind: "auto.flow" };
    const extra: ExperienceInfo = { plugin: "auto", displayName: "Automations", id: "stats", title: "Stats", mount: "thing.panel", kind: "auto.flow" };
    const s = screens([flow, extra]);
    let page = await s.x.detail(ME, "thing", "auto.flow", "t-1", core, "auto/flowchart");
    assert.equal(byId(page, "core"), undefined, "opens straight on the default panel");
    assert.equal(findAll(page, (e) => e.tag === "iframe").length, 1);
    assert.deepEqual(findAll(byId(page, "experience-tabs"), (e) => e.tag === "button").map(textContent), ["Flowchart", "Details", "Stats"]);
    // Switching to Details works and stays on Details.
    await byId(page, "experience-tab-core").on.click!();
    page = await s.x.detail(ME, "thing", "auto.flow", "t-1", core, "auto/flowchart");
    assert.ok(byId(page, "core"));
    // If the default panel crashes on another item, Details is shown automatically as fallback.
    const page2 = await s.x.detail(ME, "thing", "auto.flow", "t-2", core, "auto/flowchart");
    const key = findAll(page2, (e) => e.tag === "iframe")[0].attrs["data-experience"];
    const f = fakeFrame();
    s.x.host.attach(f.el, key);
    s.x.host.onMessage({ source: f.win, origin: "null", data: { type: "hello" } });
    s.x.host.onMessage({ source: f.win, origin: "null", data: { type: "fail", message: "boom", token: (f.posted[0] as { token: string }).token } });
    const after = await s.x.detail(ME, "thing", "auto.flow", "t-2", core, "auto/flowchart");
    assert.ok(byId(after, "core"), "crashed default panel falls back to Details");
    assert.match(textContent(byId(after, "experience-failed")), /Flowchart from the plugin Automations stopped with an error, so the details is shown/);
  });

  test("validator and install card support detail.panel and require consent on change", () => {
    const mk = (panel: string | undefined, mount = "thing.panel", kind = "flow", version = "1.0.0") => ({
      "manifest.json": JSON.stringify({
        contractVersion: "0.7",
        name: "auto",
        displayName: "Automations",
        version,
        description: "Flows.",
        author: { name: "morshedgit" },
        scopes: ["store.write"],
        store: {
          kinds: [
            {
              name: "flow",
              title: "Flow",
              plural: "Flows",
              fields: [{ name: "body", title: "Body", type: "text" }],
              ...(panel ? { detail: { panel } } : {}),
            },
          ],
        },
        actions: [],
        experiences: [{ id: "flowchart", title: "Flowchart", mount, kind }],
      }),
      "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
      "worker.ts": "export default { actions: {} };",
      "experiences/flowchart.js": "opensignoff.ready();",
    });
    const valid = mk("flowchart");
    assert.deepEqual(validateBundle(valid).errors, []);
    assert.match(textContent(bundleView(null, valid)), /opening on panel flowchart/);
    assert.ok(validateBundle(mk("missing")).errors.some((e) => /no experience with id "missing"/.test(e.message)));
    assert.ok(validateBundle(mk("flowchart", "kind.view")).errors.some((e) => /detail\.panel must name a thing\.panel experience/.test(e.message)));
    assert.ok(validateBundle(mk("flowchart", "thing.panel", "other.kind")).errors.some((e) => /is mounted on other\.kind, not auto\.flow/.test(e.message)));
    const up = validateUpgrade(mk(undefined), mk("flowchart", "thing.panel", "flow", "1.1.0"));
    assert.equal(up.ok, true);
    assert.equal(up.changedStore, true);
    assert.equal(up.needsConsent, true);
  });

  test("the Media route gets the switcher when a plugin adds a view", async () => {
    const kernel = await createFakeKernel({ seed: false });
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/experiences")) return Response.json({ experiences: [GALLERY] });
      return kernel.fetch(input as Request, init);
    };
    const shell = new Shell(httpClient("http://kernel.test/api", fetcher as typeof fetch), () => {}, { locale: "en-US", timeZone: "UTC" });
    const page = await shell.render(parseHash("#/media"));
    assert.ok(findAll(page, (e) => e.attrs.id === "experience-mode-gallery-gallery").length === 1);
    // Without experiences, Contacts is as it was.
    assert.equal(findAll(await shell.render(parseHash("#/contacts")), (e) => e.attrs.id === "experience-modes").length, 0);
  });
});

test("the install card lists each mount in plain words", () => {
  const bundle = {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "gallery",
      displayName: "Gallery",
      version: "1.0.0",
      description: "A gallery.",
      author: { name: "morshedgit" },
      scopes: ["media.read", "crm.contacts.read"],
      actions: [{ name: "count", kind: "query", description: "Counts.", inputSchema: { type: "object", additionalProperties: false, properties: {} } }],
      experiences: [
        { id: "gallery", title: "Gallery", mount: "media.view", actions: ["count"] },
        { id: "notes", title: "Notes", mount: "contact.panel" },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": "export default { actions: { async count() { return 1; } } };",
    "experiences/gallery.js": "opensignoff.ready();",
    "experiences/notes.js": "opensignoff.ready();",
  };
  const card = bundleView(null, bundle);
  const text = textContent(findAll(card, (e) => e.attrs.id === "experience-mounts")[0]);
  assert.match(text, /Adds a view of Media: Written by the plugin: the title and descriptionGallery/);
  assert.match(text, /may run the actions count as the person using it/);
  assert.match(text, /Adds a panel on each contact: Written by the plugin: the title and descriptionNotes/);
  assert.match(text, /sealed frame/);
});
