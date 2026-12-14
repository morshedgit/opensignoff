// Issue #301 in the app (docs/shell.md section 3c, docs/store.md section 10):
// a kind's cards drawn by its plugin in shadow roots, built from the
// kernel's checked tree with no HTML parsing; one card call per 50 things,
// kept by revision and plugin install with a size cap; the shell's own text
// card when a card cannot be shown; the main view with the form behind Edit;
// the Code panel; and the plugin's empty state. Uses the fake kernel
// (scripts/fixtures/fake-kernel.ts), which runs the kernel's own sanitizer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { httpClient, type KindInfo } from "../src/shell/client.ts";
import { toDom } from "../src/shell/dom.ts";
import { buildCard, CARD_BASE_CSS } from "../src/shell/card-host.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { CARD_BATCH, CARD_CACHE_MAX, StoreView } from "../src/shell/store-view.ts";
import { cardContent, findAll, pluginCard, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { createFakeKernel, type FakeKernel } from "./fixtures/fake-kernel.ts";

const FORMAT = { locale: "en-US", timeZone: "UTC" };
const FILE = "0b0e2c4a-1111-4222-8333-944455566677";
const byIds = { type: "object", additionalProperties: false, properties: { ids: { type: "array", items: { type: "string" } } } };
const byId = { type: "object", additionalProperties: false, properties: { id: { type: "string" } } };
const none = { type: "object", additionalProperties: false, properties: {} };
const at = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};

function bundle(kind: Record<string, unknown> = {}) {
  return {
    "manifest.json": JSON.stringify({
      contractVersion: "0.7",
      name: "shelf",
      displayName: "Shelf",
      version: "1.0.0",
      description: "Notes drawn as cards.",
      author: { name: "morshedgit" },
      scopes: ["store.write"],
      store: {
        kinds: [
          {
            name: "note",
            title: "Note",
            plural: "Notes",
            fields: [
              { name: "topic", title: "Topic", type: "text" },
              { name: "html", title: "HTML", type: "html", required: true },
              { name: "meta", title: "Meta", type: "json" },
              { name: "other", title: "Other", type: "link", to: "note" },
            ],
            list: { view: "cards", card: "cards", empty: "nothing", actions: ["pin"] },
            detail: { summary: ["topic"], view: "look", code: ["html", "meta"] },
            ...kind,
          },
        ],
      },
      actions: [
        { name: "cards", kind: "query", description: "Cards for notes.", inputSchema: byIds },
        { name: "look", kind: "query", description: "A note's view.", inputSchema: byId },
        { name: "nothing", kind: "query", description: "The empty state.", inputSchema: none },
        { name: "pin", title: "Pin", kind: "command", description: "Pins a note.", inputSchema: byId },
      ],
    }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "views", title: "Views", components: [{ type: "View", id: "look", title: "Look", source: "look" }, { type: "View", id: "nothing", title: "Nothing", source: "nothing" }] }] }),
    "worker.ts": "export default { actions: {} };",
  };
}

// A kernel with the shelf plugin; its card action draws each note from its
// topic: "bad" is a card the kernel refuses, "none" gets no card.
async function setup(n = 0, kind: Record<string, unknown> = {}): Promise<{ kernel: FakeKernel; shell: Shell }> {
  const kernel = await createFakeKernel({ seed: false });
  kernel.installInline(bundle(kind), {
    cards: (i: { ids: string[] }) => {
      const cards: Record<string, unknown> = {};
      for (const id of i.ids) {
        const t = kernel.things.find((x) => x.id === id);
        const topic = String(t?.data.topic ?? "");
        if (topic === "none") continue;
        cards[id] = { html: topic === "bad" ? `<p onclick="x()">${topic}</p>` : `<style>.t { color: var(--os-accent) }</style><h3 class="t">${topic}</h3><img src="/api/files/${FILE}" alt="">` };
      }
      return { cards };
    },
    pin: () => "Pinned.",
  });
  for (let i = 0; i < n; i++) kernel.things.push({ id: `n-${i}`, kind: "shelf.note", owner: "shelf", name: `Note ${i}`, data: { topic: `Topic ${i}`, html: "<p>x</p>" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
  return { kernel, shell: new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT) };
}
const cardsOf = (n: VNode) => findAll(n, (e) => e.tag === "os-card");

describe("plugin cards in a list (issue #301)", () => {
  test("each card is the plugin's, checked by the kernel, wrapped by the app: the name opens it, the buttons and who made it stay the app's", async () => {
    const { kernel, shell } = await setup(2);
    kernel.things.push({ id: "n-bad", kind: "shelf.note", owner: "shelf", name: "Bad", data: { topic: "bad", html: "x" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    kernel.things.push({ id: "n-none", kind: "shelf.note", owner: "shelf", name: "None", data: { topic: "none", html: "x" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const view = await shell.render(parseHash("#/store/shelf.note"));
    const drawn = cardsOf(view);
    assert.equal(drawn.length, 2, "the two good cards");
    const card = at(view, "row-n-0");
    const host = cardsOf(card)[0];
    assert.equal(host.attrs.href, "#/store/shelf.note/n-0");
    const content = cardContent(host)!;
    assert.deepEqual(content.nodes[0], ["h3", [["class", "t"]], ["Topic 0"]]);
    assert.equal(content.css, ".t { color: var(--os-accent) }");
    // The name is the app's link to the thing; the row's button and who made
    // it are the app's, outside the card.
    assert.ok(findAll(card, (e) => e.tag === "a" && e.attrs.href === "#/store/shelf.note/n-0" && textContent(e) === "Note 0").length >= 1);
    assert.equal(findAll(card, (e) => e.tag === "button" && textContent(e) === "Pin").length, 1);
    assert.match(textContent(card), /The plugin Shelf, 2026-12-10/);
    assert.equal(findAll(host, (e) => e.tag === "button").length, 0, "no app button inside the plugin's card");
    // The whole page in the DOM: each good card in its own shadow root.
    const hosts: El[] = [];
    const walk = (e: El | Txt) => {
      if (e instanceof Txt) return;
      if (e.getAttribute("class") === "slot-card") hosts.push(e);
      e.childNodes.forEach(walk);
    };
    walk(toDom(view, new Doc() as unknown as Document) as unknown as El);
    assert.equal(hosts.length, 2);
    assert.ok(hosts.every((x) => x.shadow && x.childNodes.length === 0));
    // A refused card, and a thing with no card, are the app's text card.
    for (const id of ["row-n-bad", "row-n-none"]) {
      const row = at(view, id);
      assert.equal(cardsOf(row).length, 0, id);
      assert.equal(findAll(row, (e) => e.tag === "a" && (e.attrs.class ?? "").includes("card-link")).length, 1, id);
    }
    // A table shows no cards and asks for none.
    kernel.cardCalls.length = 0;
    const table = await setup(3, { list: { view: "table", card: "cards" } });
    await table.shell.render(parseHash("#/store/shelf.note"));
    assert.equal(table.kernel.cardCalls.length, 0);
  });

  test("100 things take 2 card calls of 50; drawing the list again takes none; a changed thing takes one", async () => {
    const { kernel, shell } = await setup(100);
    await shell.render(parseHash("#/store/shelf.note"));
    assert.deepEqual(kernel.cardCalls.map((c) => c.ids.length), [CARD_BATCH, CARD_BATCH]);
    await shell.render(parseHash("#/store/shelf.note"));
    assert.equal(kernel.cardCalls.length, 2, "kept by revision and plugin install");
    const t = kernel.things.find((x) => x.id === "n-7")!;
    t.revision++;
    t.data = { ...t.data, topic: "Changed" };
    const view = await shell.render(parseHash("#/store/shelf.note"));
    assert.deepEqual(kernel.cardCalls.slice(2).map((c) => c.ids), [["n-7"]]);
    assert.deepEqual(cardContent(cardsOf(at(view, "row-n-7"))[0])!.nodes[0], ["h3", [["class", "t"]], ["Changed"]]);
  });

  test("the kept cards have a cap; a new plugin install asks again; a failed call is not kept", async () => {
    const { kernel } = await setup(CARD_CACHE_MAX + 1);
    const client = httpClient("http://kernel.test/api", kernel.fetch);
    const store = new StoreView({ client, onChange: () => {}, navigate: () => {} });
    const kind = (await client.listKinds()).find((k) => k.name === "shelf.note")!;
    const things = (await client.listThings("shelf.note")).things;
    await store.loadCards(kind, things);
    const calls = kernel.cardCalls.length;
    assert.equal(calls, Math.ceil((CARD_CACHE_MAX + 1) / CARD_BATCH));
    // The first one kept went first, to stay at the cap.
    await store.loadCards(kind, things.slice(1));
    assert.equal(kernel.cardCalls.length, calls, "the rest are kept");
    await store.loadCards(kind, things.slice(0, 1));
    assert.equal(kernel.cardCalls.length, calls + 1, "the first was let go");
    // Another install of the plugin: its cards are asked for again.
    const upgraded: KindInfo = { ...kind, build: "1.0.1 later" };
    kernel.cardCalls.length = 0;
    const fresh = new StoreView({ client, onChange: () => {}, navigate: () => {} });
    await fresh.loadCards(kind, things.slice(0, 3));
    await fresh.loadCards(upgraded, things.slice(0, 3));
    assert.equal(kernel.cardCalls.length, 2);
    // A failed call: text cards now, and asked again next time.
    const failing = { ...client, getCards: async () => Promise.reject(new Error("down")) };
    const s = new StoreView({ client: failing, onChange: () => {}, navigate: () => {} });
    const got = await s.loadCards(kind, things.slice(0, 2));
    assert.deepEqual([...got.values()], [null, null]);
    let asked = 0;
    const counting = { ...client, getCards: async (k: string, ids: readonly string[]) => (asked++, client.getCards(k, ids)) };
    const again = new StoreView({ client: counting, onChange: () => {}, navigate: () => {} });
    await again.loadCards(kind, things.slice(0, 2));
    await again.loadCards(kind, things.slice(0, 2));
    assert.equal(asked, 1);
  });

  test("with no things, the plugin's empty state in a sealed frame", async () => {
    const { shell } = await setup(0);
    const view = await shell.render(parseHash("#/store/shelf.note"));
    const frames = findAll(view, (e) => e.tag === "iframe");
    assert.deepEqual(frames.map((f) => [f.attrs.src, f.attrs.sandbox]), [["/api/plugins/shelf/views/nothing", ""]]);
    assert.ok(at(view, "kind-empty"));
  });
});

// ---------------------------------------------------------------- the DOM
// A document with shadow roots: createElement, createTextNode, setAttribute,
// appendChild, addEventListener and attachShadow. Writing innerHTML throws.
class El {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly childNodes: (El | Txt)[] = [];
  readonly listeners = new Map<string, ((e: unknown) => void)[]>();
  shadow: El | null = null;
  adoptedStyleSheets: unknown[] = [];
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  set innerHTML(_: string) {
    throw new Error("innerHTML must not be used");
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  appendChild<T extends El | Txt>(c: T) {
    this.childNodes.push(c);
    return c;
  }
  addEventListener(t: string, fn: (e: unknown) => void) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]);
  }
  attachShadow(o: { mode: string }) {
    assert.equal(o.mode, "closed");
    this.shadow = new El("#shadow-root");
    return this.shadow;
  }
  closest(sel: string): El | null {
    return sel.includes("a[href]") && this.tagName === "A" && this.attrs.has("href") ? this : null;
  }
  get text(): string {
    return this.childNodes.map((c) => (c instanceof Txt ? c.data : c.text)).join("");
  }
}
class Txt {
  readonly data: string;
  constructor(data: string) {
    this.data = data;
  }
}
class Doc {
  readonly defaultView = { location: { hash: "" } };
  createElement(tag: string) {
    return new El(tag);
  }
  createTextNode(data: string) {
    return new Txt(data);
  }
}
class Sheet {
  text = "";
  replaceSync(t: string) {
    this.text = t;
  }
}

describe("a card in its shadow root (issue #301)", () => {
  const content = { nodes: [["h3", [["class", "t"]], ["Hi ", ["a", [["href", "https://example.com/x"], ["target", "_blank"], ["rel", "noopener noreferrer"]], ["more"]]]], ["img", [["src", `/api/files/${FILE}`], ["alt", ""]], []]] as never, css: ".t { color: red }" };

  test("is built with createElement in a closed shadow root, its CSS adopted, and a click opens the thing", () => {
    const g = globalThis as { CSSStyleSheet?: unknown };
    const before = g.CSSStyleSheet;
    g.CSSStyleSheet = Sheet;
    try {
      const doc = new Doc();
      const frame = toDom(pluginCard(content, "#/store/shelf.note/n-1", ["fallback"]), doc as unknown as Document) as unknown as El;
      // The app's frame clips the host, whatever the card's CSS does to it.
      assert.equal(frame.getAttribute("class"), "slot-card-frame");
      assert.equal(frame.childNodes.length, 1);
      const host = frame.childNodes[0] as El;
      assert.equal(host.getAttribute("class"), "slot-card");
      const root = host.shadow!;
      assert.ok(root, "a shadow root");
      assert.deepEqual((root.adoptedStyleSheets as Sheet[]).map((s) => s.text), [CARD_BASE_CSS, ".t { color: red }"]);
      assert.equal(root.text, "Hi more");
      assert.equal(host.text, "", "nothing of the card outside its shadow root");
      // A click on the card opens the thing; a click on its link does not.
      const click = (target: unknown) => root.listeners.get("click")!.forEach((fn) => fn({ target }));
      click(root.childNodes[0]);
      assert.equal(doc.defaultView.location.hash, "#/store/shelf.note/n-1");
      doc.defaultView.location.hash = "";
      const link = (root.childNodes[0] as El).childNodes[1];
      click(link);
      assert.equal(doc.defaultView.location.hash, "");
    } finally {
      g.CSSStyleSheet = before;
    }
  });

  test("light and dark through the theme: the card's base CSS and the app's slot rules use only theme variables the app defines", () => {
    const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    const used = [...CARD_BASE_CSS.matchAll(/var\((--os-[a-z0-9-]+)\)/g)].map((m) => m[1]);
    assert.ok(used.length >= 2);
    for (const v of used) assert.match(css, new RegExp(`^\\s*${v}:`, "m"), `${v} is defined by the app's theme`);
    assert.doesNotMatch(CARD_BASE_CSS, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    // The frame clips the card's host to its place; the host cannot outgrow it.
    const rule = (sel: string) => css.split("\n").find((l) => l.startsWith(`${sel} {`)) ?? "";
    for (const d of ["overflow: clip", "contain: paint", "max-width: 100%", "max-height: 32rem"]) assert.ok(rule(".slot-card-frame").includes(d), d);
    for (const d of ["box-sizing: border-box", "max-width: 100%", "margin: 0", "inset: auto", "overflow: hidden"]) assert.ok(rule(".slot-card").includes(d), d);
    const rules = css.split("\n").filter((l) => /^\.(slot-card|kind-empty|empty-frame|code-panel|code-ids)\b/.test(l));
    assert.ok(rules.length >= 5, "the slot rules");
    for (const r of rules) assert.doesNotMatch(r, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(white|black)\b/i, r);
  });

  test("the shell checks the tree again: anything off its allow-lists, and a browser with no shadow DOM, give the text card", () => {
    const doc = new Doc();
    for (const bad of [
      [["script", [], ["alert(1)"]]],
      [["p", [["onclick", "x()"]], ["x"]]],
      [["a", [["href", "javascript:alert(1)"]], ["x"]]],
      [["a", [["href", "//evil.example.com"]], ["x"]]],
      [["img", [["src", "https://outside.example.com/x.png"]], []]],
      [["p", [["style", "position:fixed"]], ["x"]]],
      [["iframe", [], []]],
      ["ok", ["p"]],
    ]) {
      const parent = new El("div");
      assert.equal(buildCard(bad as never, parent as never, doc as never), false, JSON.stringify(bad));
      const host = toDom(pluginCard({ nodes: bad as never, css: "" }, "#/store/shelf.note/n-1", ["The text card"]), doc as unknown as Document) as unknown as El;
      assert.equal(host.getAttribute("class"), "slot-card-fallback", JSON.stringify(bad));
      assert.equal(host.text, "The text card");
    }
    // No shadow DOM: the text card.
    const plain = { createElement: (t: string) => Object.assign(new El(t), { attachShadow: undefined }), createTextNode: (d: string) => new Txt(d) };
    const host = toDom(pluginCard(content, "#/store/shelf.note/n-1", ["The text card"]), plain as unknown as Document) as unknown as El;
    assert.equal(host.text, "The text card");
    // Only a thing's address opens from a card.
    assert.throws(() => pluginCard(content, "javascript:alert(1)", []), /opens a thing/);
  });
});

describe("display slots beside a plugin's experiences (issues #296, #301)", () => {
  test("the Standard view mode of a kind's list shows the plugin's cards; a saved thing's Details tab shows its main view beside the plugin's panels", async () => {
    const { kernel } = await setup(3);
    const mode = { plugin: "shelf", displayName: "Shelf", id: "wall", title: "Wall", mount: "kind.view", kind: "shelf.note" };
    const panel = { plugin: "shelf", displayName: "Shelf", id: "near", title: "Nearby", mount: "thing.panel", kind: "shelf.note" };
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/experiences")) return Response.json({ experiences: [mode, panel] });
      return kernel.fetch(input as Request, init);
    };
    const shell = new Shell(httpClient("http://kernel.test/api", fetcher as typeof fetch), () => {}, FORMAT);
    const list = await shell.render(parseHash("#/store/shelf.note"));
    assert.ok(at(list, "experience-mode-shelf-wall"), "the plugin's view mode is offered");
    assert.equal(cardsOf(list).length, 3, "Standard: the kind's list with the plugin's cards");
    assert.equal(kernel.cardCalls.length, 1);
    const item = await shell.render(parseHash("#/store/shelf.note/n-0"));
    assert.ok(at(item, "experience-tab-shelf-near"), "the plugin's panel is a tab");
    assert.ok(at(item, "thing-view"), "Details: the main view");
    assert.ok(at(item, "detail-edit"));
    assert.ok(at(item, "detail-code"));
  });
});

describe("a thing's main view, the form behind Edit, and the Code panel (issue #301)", () => {
  test("the Code panel holds the code fields, out of the layout, with the ids to copy; Save keeps them", async () => {
    const { kernel, shell } = await setup(2);
    kernel.things[0].data = { topic: "First", html: "<p>Saved</p>", meta: { a: 1 }, other: "n-1" };
    const view = await shell.render(parseHash("#/store/shelf.note/n-0"));
    const code = at(view, "detail-code");
    assert.equal(code.tag, "details");
    assert.equal(code.attrs.open, undefined, "closed: nothing required is empty");
    assert.match(textContent(findAll(code, (e) => e.tag === "summary")[0]), /^<\/> Code 2 fields$/);
    const areas = findAll(code, (e) => e.tag === "textarea");
    assert.deepEqual(areas.map((a) => [a.attrs.name, a.attrs.class]), [["f:html", "code"], ["f:meta", "code"]]);
    assert.equal(textContent(areas[1]), JSON.stringify({ a: 1 }, null, 2));
    // Not in the summary, the groups or More.
    const edit = at(view, "detail-edit");
    assert.equal(findAll(edit, (e) => e.attrs.name === "f:html" || e.attrs.name === "f:meta").length, 0);
    assert.deepEqual(findAll(edit, (e) => e.attrs.name === "f:other").length, 1, "the other fields stay in the form");
    // The thing's id to copy.
    assert.equal(textContent(at(view, "code-id-0")), "n-0");
    // Save sends the code fields with the rest.
    await at(view, "store-form").on.submit!({ name: "Note 0", "f:topic": "First", "f:html": "<p>New</p>", "f:meta": '{"b":2}', "f:other": "n-1" }, {});
    assert.deepEqual(kernel.things[0].data, { topic: "First", html: "<p>New</p>", meta: { b: 2 }, other: "n-1" });
  });

  test("a new thing has no view and no Edit fold; a required code field left empty opens the Code panel", async () => {
    const { shell } = await setup(0);
    const fresh = await shell.render(parseHash("#/store/shelf.note/new"));
    assert.equal(findAll(fresh, (e) => e.attrs.id === "thing-view" || e.attrs.id === "detail-edit" || e.tag === "iframe").length, 0);
    assert.equal(at(fresh, "detail-code").attrs.open, "", "html is required and empty");
    assert.equal(findAll(fresh, (e) => e.attrs.id === "code-ids").length, 0, "no ids before it is saved");
  });

  test("a kind with no slots looks as before", async () => {
    const kernel = await createFakeKernel({ seed: false });
    kernel.kinds.push({ name: "plain.note", title: "Note", plural: "Notes", owner: "plain", list: { columns: [], actions: [], view: "cards" }, fields: [{ name: "topic", title: "Topic", type: "text" }] });
    kernel.things.push({ id: "p-1", kind: "plain.note", owner: "plain", name: "One", data: { topic: "x" }, revision: 1, updatedAt: "2026-12-10T10:00:00.000Z", updatedBy: null });
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, FORMAT);
    const list = await shell.render(parseHash("#/store/plain.note"));
    assert.equal(cardsOf(list).length, 0);
    assert.equal(kernel.cardCalls.length, 0);
    const item = await shell.render(parseHash("#/store/plain.note/p-1"));
    assert.equal(findAll(item, (e) => ["thing-view", "detail-edit", "detail-code"].includes(e.attrs.id ?? "")).length, 0);
  });
});
