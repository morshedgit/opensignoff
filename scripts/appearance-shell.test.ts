// Issue #259 in the admin app (docs/shell.md sections 1, 3b and 3e): menu
// areas that fold, with icons, ordered by a layout; a kind's list as a board
// or cards; the install card's theme part and its warning about fixed
// colours; Settings, Appearance; the app's stylesheet and the frame for a
// theme's sample. Against the fixture kernel (scripts/fixtures/fake-kernel.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { bundleView } from "../src/shell/approvals.ts";
import { httpClient } from "../src/shell/client.ts";
import { areaStore } from "../src/shell/menu.ts";
import { modeStore } from "../src/shell/appearance-view.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { CACHE_MAX_AGE_MS, ClientCache } from "../src/shell/cache.ts";
import { findAll, previewFrame, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { DEFAULT_THEME, DENSITY_VARS, MENU_AREAS, THEME_COLORS, COLOR_VAR, fixedStyles } from "../contract/v0/theme.ts";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { createFakeKernel, marketingBundles } from "./fixtures/fake-kernel.ts";

const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id}`);
  return found;
};
const areas = (bar: VNode) =>
  findAll(bar, (e) => /^nav-section-\d/.test(e.attrs.id ?? "")).map((s) => {
    const button = findAll(s, (e) => e.tag === "button")[0];
    const list = findAll(s, (e) => e.tag === "ul")[0];
    return { label: textContent(findAll(button, (e) => (e.attrs.class ?? "").split(" ").includes("navlabel"))[0]), icon: findAll(button, (e) => /\bic-(?!chev)/.test(e.attrs.class ?? ""))[0]?.attrs.class, open: button.attrs["aria-expanded"] === "true" && list.attrs.hidden === undefined, key: button.attrs.value };
  });

const manifest = (name: string, extra: Record<string, unknown>) =>
  JSON.stringify({ contractVersion: "0.7", name, displayName: name[0].toUpperCase() + name.slice(1), version: "1.0.0", description: `${name}.`, author: { name: "morshedgit" }, scopes: [], actions: [], ...extra });
const kindPlugin = (name: string, section: string): Bundle => ({
  "manifest.json": manifest(name, { scopes: ["store.write"], store: { kinds: [{ name: "item", title: "Item", plural: `${name} items`, menu: { section }, fields: [{ name: "a", title: "A", type: "text" }] }] } }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
  "worker.ts": "export default { actions: {} };",
});
const layoutPlugin = (layout: unknown): Bundle => ({
  "manifest.json": manifest("arrange", { layout }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
  "worker.ts": "export default { actions: {} };",
});
const OCEAN = {
  colors: {
    light: { background: "#f6fbff", surface: "#ffffff", text: "#0b1f33", muted: "#3d5368", accent: "#0b5cad", danger: "#a1191b", success: "#1b6b3a", border: "#c9d8e6" },
    dark: { background: "#07131f", surface: "#0e2133", text: "#e8f2fb", muted: "#a9bfd3", accent: "#7cc0ff", danger: "#ff9c94", success: "#7fd6a0", border: "#22405c" },
  },
  radius: "4px",
};

async function setUp(o: { closed?: string[]; extra?: Bundle[] } = {}) {
  const kernel = await createFakeKernel({ seed: false, role: "owner" });
  for (const b of marketingBundles()) kernel.installInline(b.files, b.actions);
  kernel.installInline(kindPlugin("loyalty", "Loyalty"), {});
  kernel.installInline(kindPlugin("ads", "ads"), {});
  for (const b of o.extra ?? []) kernel.installInline(b, {});
  const memory = new Map<string, string>([["opensignoff.closedAreas", JSON.stringify(o.closed ?? [])]]);
  const store = areaStore({ getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, v) });
  const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, { locale: "en-US", timeZone: "UTC" }, { areas: store });
  return { kernel, shell, store, memory };
}

describe("menu areas", () => {
  test("two plugins choosing Marketing share one area; a new name gets its own; suggested areas carry their icons", async () => {
    const { shell } = await setUp();
    const bar = byId(await shell.render(parseHash("#/")), "sidebar");
    assert.deepEqual(areas(bar).map((a) => [a.label, a.icon]), [
      ["ads", "ic ic-target"],
      ["Loyalty", "ic ic-layers"],
      ["Marketing", "ic ic-mega"],
    ]);
    // Campaigns and Audiences both under Marketing.
    // Issue #280: entries name their plugin only in the tooltip.
    assert.equal(textContent(byId(bar, "nav-area-2")), "CampaignsSegmentsTemplates");
    assert.deepEqual(MENU_AREAS.map((a) => a.name), ["Marketing", "Sales", "Ads", "Analytics", "SEO", "Content", "Operations"]);
  });

  test("an area closed in this browser stays closed, except the one holding the open page", async () => {
    const { shell } = await setUp({ closed: ["marketing", "loyalty"] });
    const home = areas(byId(await shell.render(parseHash("#/")), "sidebar"));
    assert.deepEqual(home.map((a) => [a.key, a.open]), [["ads", true], ["loyalty", false], ["marketing", false]]);
    const onCampaigns = areas(byId(await shell.render(parseHash("#/store/campaigns.campaign")), "sidebar"));
    assert.deepEqual(onCampaigns.map((a) => [a.key, a.open]), [["ads", true], ["loyalty", false], ["marketing", true]]);
  });

  test("the browser remembers a fold; storage that fails leaves every area open", () => {
    const memory = new Map<string, string>();
    const store = areaStore({ getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, v) });
    store.set("marketing", false);
    store.set("sales", false);
    store.set("sales", true);
    assert.deepEqual([...store.closed()], ["marketing"]);
    const broken = areaStore({ getItem: () => "{not json", setItem: () => assert.fail("full") });
    assert.equal(broken.closed().size, 0);
    assert.doesNotThrow(() => areaStore({ getItem: () => null, setItem: () => { throw new Error("quota"); } }).set("x", false));
    assert.equal(areaStore(null).closed().size, 0);
  });

  test("a layout orders the areas and gives them icons; the kernel's own sections keep their places", async () => {
    const { shell } = await setUp({ extra: [layoutPlugin({ sections: [{ name: "Marketing", icon: "pen" }, { name: "Loyalty", icon: "tag" }] })] });
    const bar = byId(await shell.render(parseHash("#/")), "sidebar");
    assert.deepEqual(areas(bar).map((a) => [a.label, a.icon]), [
      ["Marketing", "ic ic-pen"],
      ["Loyalty", "ic ic-tag"],
      ["ads", "ic ic-target"],
    ]);
    const hrefs = findAll(bar, (e) => e.tag === "a").map((a) => a.attrs.href);
    assert.ok(hrefs.indexOf("#/approvals") < hrefs.indexOf("#/store/campaigns.campaign") && hrefs.indexOf("#/store/ads.item") < hrefs.indexOf("#/plugins"), hrefs.join());
  });
});

describe("the Home layout", () => {
  test("a layout picks the plugin cards on Home and their order; the kernel's cards stay first", async () => {
    const none = { type: "object", additionalProperties: false, properties: {} };
    const stats: Bundle = {
      "manifest.json": manifest("stats", { actions: [{ name: "count", kind: "query", description: "A count.", inputSchema: none }] }),
      "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "p", title: "P", components: ["one", "two", "three"].map((id) => ({ type: "StatCard", id, label: id, source: "count", field: "n", home: true })) }] }),
      "worker.ts": "export default { actions: { async count() { return { n: 1 }; } } };",
    };
    const cards = async (extra: Bundle[], plain = false) => {
      const kernel = await createFakeKernel({ seed: false, role: "owner" });
      kernel.installInline(stats, { count: () => ({ n: 1 }) });
      for (const b of extra) kernel.installInline(b, {});
      const home = await new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, undefined, { plain }).render(parseHash("#/"));
      return findAll(home, (e) => /^home-/.test(e.attrs.id ?? "")).map((e) => e.attrs.id);
    };
    assert.deepEqual((await cards([])).filter((id) => id.startsWith("home-card-")), ["home-card-stats-one", "home-card-stats-two", "home-card-stats-three"]);
    const laid = await cards([layoutPlugin({ home: ["stats.three", "stats.one"] })]);
    assert.deepEqual(laid.filter((id) => id.startsWith("home-card-")), ["home-card-stats-three", "home-card-stats-one"]);
    assert.ok(laid.indexOf("home-waiting") < laid.indexOf("home-card-stats-three"), laid.join());
    // /?plain: as if no layout were active.
    assert.deepEqual(await cards([layoutPlugin({ home: ["stats.three"] })], true), await cards([]));
  });
});

describe("a kind's list as a board or cards", () => {
  const thing = (id: string, status: string) => ({ id, kind: "campaigns.campaign", owner: "core", name: `Campaign ${id}`, data: { subject: `Subject ${id}`, audience: "all", status }, revision: 1, updatedAt: "2026-12-01T00:00:00Z", updatedBy: null });

  test("a layout plugin shows a kind as a board grouped by its status field, every lane in the options' order", async () => {
    const { kernel, shell } = await setUp({ extra: [layoutPlugin({ lists: [{ kind: "campaigns.campaign", view: "board" }] })] });
    kernel.things.push(thing("c1", "sent"), thing("c2", "draft"), thing("c3", "sent"));
    const page = await shell.render(parseHash("#/store/campaigns.campaign"));
    const board = byId(page, "store-board");
    assert.deepEqual(findAll(board, (e) => e.tag === "h4").map(textContent), ["draft 1", "waiting 0", "sent 2"]);
    // Issue #280: an empty lane is its header only; the first offers "+ New".
    assert.equal(findAll(byId(board, "lane-1"), (e) => e.tag === "ul" || e.tag === "article").length, 0);
    assert.equal(byId(byId(board, "lane-0"), "lane-new").attrs.href, "#/store/campaigns.campaign/new");
    // The whole card opens the thing: its name's link covers it (shell.css).
    const link = findAll(byId(board, "row-c2"), (e) => e.tag === "a")[0];
    assert.equal(link.attrs.class, "card-link");
    assert.equal(link.attrs.href, "#/store/campaigns.campaign/c2");
    assert.match(textContent(byId(board, "lane-2")), /Campaign c1.*Campaign c3/);
    // The row's buttons and status line are on each card.
    assert.ok(findAll(board, (e) => e.attrs.id === "act-sendCampaign-c2").length === 1);
    assert.equal(findAll(page, (e) => e.attrs.id === "store-status").length, 0, "the lanes take the tabs' place");
    assert.equal(findAll(page, (e) => e.attrs.id === "store-list").length, 0);
  });

  test("an empty board keeps its lanes, each its header only, with + New in the first (issue #280)", async () => {
    const { shell } = await setUp({ extra: [layoutPlugin({ lists: [{ kind: "campaigns.campaign", view: "board" }] })] });
    const page = await shell.render(parseHash("#/store/campaigns.campaign"));
    const board = byId(page, "store-board");
    assert.deepEqual(findAll(board, (e) => e.tag === "h4").map(textContent), ["draft 0", "waiting 0", "sent 0"]);
    assert.equal(findAll(board, (e) => e.tag === "ul").length, 0);
    assert.equal(findAll(board, (e) => e.attrs.id === "lane-new").length, 1);
    assert.doesNotMatch(textContent(page), /Nothing here yet/);
  });

  test("a kind may ask for cards itself; without a status field a board stays a table", async () => {
    const { kernel, shell } = await setUp({ extra: [layoutPlugin({ lists: [{ kind: "audiences.segment", view: "board" }, { kind: "audiences.template", view: "cards" }] })] });
    kernel.things.push({ id: "s1", kind: "audiences.segment", owner: "core", name: "VIPs", data: { rule: "spent > 100" }, revision: 1, updatedAt: "2026-12-01T00:00:00Z", updatedBy: null });
    kernel.things.push({ id: "t1", kind: "audiences.template", owner: "core", name: "Welcome", data: { subject: "Hi" }, revision: 1, updatedAt: "2026-12-01T00:00:00Z", updatedBy: null });
    assert.ok(byId(await shell.render(parseHash("#/store/audiences.segment")), "store-list"));
    const cards = byId(await shell.render(parseHash("#/store/audiences.template")), "store-cards");
    assert.match(textContent(cards), /Welcome.*SubjectHi/);
  });
});

describe("the install card and Settings, Appearance", () => {
  const themeBundle = (theme: unknown): Bundle => ({ "manifest.json": manifest("ocean", { theme }), "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }), "worker.ts": "export default { actions: {} };" });

  test("only a first install says the theme becomes active; the card shows the logo", () => {
    const logo = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const first = byId(bundleView(null, themeBundle({ ...OCEAN, logo })), "bundle-theme");
    assert.match(textContent(first), /Approving makes it the active theme/);
    assert.equal(byId(first, "theme-logo").attrs.src, `/api/files/${logo}`);
    const next = themeBundle({ ...OCEAN, radius: "6px" });
    next["manifest.json"] = next["manifest.json"].replace('"1.0.0"', '"1.1.0"');
    const upgrade = byId(bundleView(themeBundle(OCEAN), next), "bundle-theme");
    assert.doesNotMatch(textContent(upgrade), /active theme for everyone/);
    assert.match(textContent(upgrade), /does not change which theme is active/);
  });

  test("a theme's card shows each colour in both modes and the kernel's sample in a sealed frame", () => {
    const card = bundleView(null, themeBundle(OCEAN));
    const palette = byId(card, "theme-palette");
    assert.match(textContent(palette), /background#f6fbff#07131f/);
    assert.match(textContent(palette), /accent#0b5cad#7cc0ff/);
    const [frame] = findAll(byId(card, "bundle-theme"), (e) => e.tag === "iframe");
    assert.equal(frame.attrs.sandbox, "");
    assert.match(frame.attrs.src, /^\/api\/theme\/sample\?t=[A-Za-z0-9_-]+$/);
    assert.deepEqual(JSON.parse(Buffer.from(frame.attrs.src.split("t=")[1], "base64url").toString()), OCEAN);
    // Only the kernel's sample path: nothing else with a query string.
    assert.throws(() => previewFrame("/api/theme/sample?t=a&b=c", "t", "c"), /only show/);
  });

  test("the card of a design that covers the app says so, and how to open the app without it", () => {
    const b: Bundle = { ...themeBundle(undefined as never), "kit.css": ".kit-a{color:red}" };
    b["manifest.json"] = JSON.stringify({ ...JSON.parse(b["manifest.json"]), kit: "app" });
    const text = textContent(byId(bundleView(null, b), "bundle-kit"));
    assert.match(text, /every screen, approvals and sign-in included.*open the app with \/\?plain/);
    assert.doesNotMatch(text, /\$\{/);
  });

  test("a theme with a wrong value: its card says the validator refused it and draws no sample", () => {
    const low = { ...OCEAN, colors: { ...OCEAN.colors, light: { ...OCEAN.colors.light, text: "red" } } };
    const card = bundleView(null, themeBundle(low));
    assert.match(textContent(card), /schema\./);
    assert.equal(findAll(byId(card, "bundle-theme"), (e) => e.tag === "iframe").length, 0);
  });

  test("the install card warns about fixed colours and fonts in a View, and still validates", () => {
    const b: Bundle = {
      "manifest.json": manifest("looks", { actions: [{ name: "look", kind: "query", description: "A screen.", inputSchema: { type: "object", additionalProperties: false, properties: {} } }] }),
      "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "p", title: "P", components: [{ type: "View", id: "look", title: "Look", source: "look" }] }] }),
      "worker.ts": 'export default { actions: { async look() { return { html: "<p style=\\"color: #ff0000; background: rgb(0, 0, 0); font-family: Comic Sans MS\\">x</p><p style=\\"color: var(--os-text); font-family: var(--os-font)\\">y</p>" }; } } };',
    };
    assert.equal(validateBundle(b).ok, true);
    assert.deepEqual(fixedStyles(b["worker.ts"]), { colors: 2, fonts: 1 });
    assert.match(textContent(byId(bundleView(null, b), "warning-view.fixed-styles")), /2 fixed colours and 1 fixed font; this screen may not follow your theme/);
    // No View: email HTML alone is not counted.
    const noView = { ...b, "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }) };
    assert.deepEqual(validateBundle(noView).warnings, []);
  });

  test("Settings, Appearance: the Owner switches the theme and the stylesheet is asked for again", async () => {
    const kernel = await createFakeKernel({ seed: false, role: "owner" });
    kernel.installInline(themeBundle(OCEAN), {});
    let changed = 0;
    let rerender = () => {};
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => rerender(), undefined, { themeChanged: () => changed++ });
    const page = await shell.render(parseHash("#/settings/appearance"));
    assert.equal(textContent(findAll(byId(page, "nav-area-settings"), (e) => e.attrs["aria-current"] === "page")[0]), "Appearance");
    const select = byId(page, "f-theme");
    assert.equal(findAll(select, (e) => e.tag === "option" && e.attrs.selected !== undefined).map(textContent).join(), "Ocean");
    const form = byId(page, "form-theme");
    await (form as VElement & { on: { submit: (v: Record<string, string>) => Promise<void> } }).on.submit({ plugin: "" });
    assert.equal(changed, 1);
    assert.equal((await (await kernel.fetch(new Request("http://kernel.test/api/appearance"))).json()).theme, null);
    // The next read of the menu does not ask again for the same change.
    await shell.render(parseHash("#/"));
    assert.equal(changed, 1);
  });

  // Issue #277: light or dark, per person and per browser.
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
  };
  const rootEl = () => {
    const attrs = new Map<string, string>();
    return { setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k), attrs };
  };

  test("the person's light or dark choice is remembered in this browser and put on the page's root at once", () => {
    const storage = memory();
    const root = rootEl();
    const store = modeStore(storage, root);
    assert.equal(store.get(), null);
    assert.equal(root.attrs.has("data-mode"), false);
    store.set("dark");
    assert.equal(root.attrs.get("data-mode"), "dark");
    // A new page in the same browser starts in it, before anything is drawn.
    const again = rootEl();
    assert.equal(modeStore(storage, again).get(), "dark");
    assert.equal(again.attrs.get("data-mode"), "dark");
    store.set(null);
    assert.equal(root.attrs.has("data-mode"), false);
    assert.equal(storage.m.size, 0);
    // Anything else stored is ignored; no storage still works for the page.
    storage.setItem("opensignoff.mode", "purple");
    assert.equal(modeStore(storage, rootEl()).get(), null);
    const bare = rootEl();
    modeStore(null, bare).set("light");
    assert.equal(bare.attrs.get("data-mode"), "light");
  });

  test("Settings, Appearance: every role picks light or dark for this browser, without asking the kernel; the default names the theme's mode", async () => {
    const kernel = await createFakeKernel({ seed: false, role: "staff" });
    kernel.installInline(themeBundle({ ...OCEAN, mode: "dark" }), {});
    const storage = memory();
    const root = rootEl();
    const mode = modeStore(storage, root);
    let drawn = 0;
    let themeAsked = 0;
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => drawn++, undefined, { mode, themeChanged: () => themeAsked++ });
    const page = await shell.render(parseHash("#/settings/appearance"));
    const select = byId(page, "f-mode");
    assert.equal(select.attrs.disabled, undefined);
    assert.deepEqual(findAll(select, (e) => e.tag === "option").map(textContent), ["The theme's default (dark)", "Light", "Dark", "Follow this device"]);
    // Staff cannot change the theme, and the page says only that.
    assert.equal(byId(page, "f-theme").attrs.disabled, "");
    assert.match(textContent(page), /Only an Owner can change the theme and the layout\./);
    const before = kernel.requests.length;
    const drawnBefore = drawn;
    await (byId(page, "form-mode") as VElement & { on: { submit: (v: Record<string, string>) => void } }).on.submit({ mode: "light" });
    assert.equal(root.attrs.get("data-mode"), "light");
    assert.equal(storage.getItem("opensignoff.mode"), "light");
    assert.equal(drawn, drawnBefore + 1);
    assert.equal(themeAsked, 0);
    assert.equal(kernel.requests.length, before);
    const next = await shell.render(parseHash("#/settings/appearance"));
    assert.match(textContent(next), /Light is in use in this browser\./);
    assert.equal(findAll(byId(next, "f-mode"), (e) => e.tag === "option" && e.attrs.selected !== undefined).map(textContent).join(), "Light");
    // The kernel's own fonts hold on this screen (issue #259).
    assert.ok(findAll(byId(next, "appearance"), (e) => e.attrs.id === "form-mode").length);
  });

  test("the install card names the rest of the skin: dark by default, ink buttons, compact, the waiting colour", () => {
    const skin = { ...OCEAN, mode: "dark", buttons: { primary: "ink" }, density: "compact", colors: { light: { ...OCEAN.colors.light, warning: "#8a4b00" }, dark: { ...OCEAN.colors.dark, warning: "#f2b84b" } } };
    const card = byId(bundleView(null, themeBundle(skin)), "bundle-theme");
    assert.match(textContent(byId(card, "theme-skin")), /^Dark by default \(each person can switch in Settings, Appearance\); primary buttons in the text colour; compact rows, buttons and inputs\.$/);
    assert.match(textContent(byId(card, "theme-palette")), /warning#8a4b00#f2b84b/);
  });

  test("a theme that becomes active elsewhere (an approved install) reloads the stylesheet at the next read of the menu", async () => {
    const kernel = await createFakeKernel({ seed: false, role: "owner" });
    let changed = 0;
    // Issue #331: the menu is read through the client cache, again once its
    // reads are older than CACHE_MAX_AGE_MS.
    let now = 0;
    const shell = new Shell(httpClient("http://kernel.test/api", kernel.fetch), () => {}, undefined, { themeChanged: () => changed++, cache: new ClientCache({ now: () => now }) });
    await shell.render(parseHash("#/"));
    await shell.render(parseHash("#/"));
    assert.equal(changed, 0, "nothing changed");
    kernel.installInline(themeBundle(OCEAN), {});
    await shell.render(parseHash("#/"));
    assert.equal(changed, 0, "the menu as read a moment ago");
    now += CACHE_MAX_AGE_MS;
    await shell.render(parseHash("#/"));
    assert.equal(changed, 1);
  });
});

describe("the app's stylesheet", () => {
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");

  test("its --os-* defaults are the contract's, so a View frame and the app agree without a theme", () => {
    const [light, dark] = css.split("@media (prefers-color-scheme: dark)");
    for (const c of THEME_COLORS) {
      assert.match(light, new RegExp(`${COLOR_VAR[c]}: ${DEFAULT_THEME.colors.light[c]};`), c);
      assert.match(dark, new RegExp(`${COLOR_VAR[c]}: ${DEFAULT_THEME.colors.dark[c]};`), c);
    }
    assert.match(light, new RegExp(`--os-radius: ${DEFAULT_THEME.radius};`));
    assert.match(light, /--os-font: system-ui/);
    // Issue #277: the waiting colour, the strong border and the density.
    for (const c of ["warning", "borderStrong"] as const) {
      assert.match(light, new RegExp(`${COLOR_VAR[c]}: ${DEFAULT_THEME.colors.light[c]};`), c);
      assert.match(dark, new RegExp(`${COLOR_VAR[c]}: ${DEFAULT_THEME.colors.dark[c]};`), c);
    }
    for (const [k, v] of Object.entries(DENSITY_VARS.comfortable)) assert.match(light, new RegExp(`${k}: ${v};`), k);
  });

  test("light or dark: the person's choice (data-mode) wins over the device, and both dark blocks hold the same values", () => {
    const blocks = [...css.matchAll(/(:root:not\(\[data-mode="light"\]\)|:root\[data-mode="dark"\]) \{([^}]*)\}/g)];
    assert.equal(blocks.length, 2);
    const vars = (b: string) => b.split(";").map((x) => x.trim()).filter((x) => x.startsWith("--")).sort();
    assert.deepEqual(vars(blocks[0][2]), vars(blocks[1][2]));
    assert.match(blocks[1][2], /color-scheme: dark;/);
    assert.match(css, /:root\[data-mode="light"\] \{ color-scheme: light; \}/);
    // The rules use the new names: waiting badges, the strong border, the
    // primary button, the density and the canvas.
    for (const [name, os] of [["--warn", "--os-warning"], ["--warn-bg", "--os-warning-soft"], ["--edge", "--os-border-strong"]]) assert.match(css, new RegExp(`${name}: var\\(${os}\\);`), name);
    assert.match(css, /button\.primary \{ background: var\(--os-primary\); border-color: var\(--os-primary\); color: var\(--os-on-primary\);/);
    assert.match(css, /\.ni, \.gh \{[^}]*min-height: var\(--os-row-menu\)/);
    assert.match(css, /button, a\.button \{[^}]*min-height: var\(--os-row-button\)/);
    assert.match(css, /input, select, textarea \{[^}]*min-height: var\(--os-row-input\)/);
    const parts = readFileSync(new URL("../src/styles/parts.css", import.meta.url), "utf8");
    assert.match(parts, /\.kit-table th, \.kit-table td \{[^}]*padding: calc\(var\(--os-cell-pad\) \+ 2px\) 16px/);
    assert.match(css, /\.col \{[^}]*background: var\(--canvas-bg, var\(--os-canvas\)\)/);
    assert.match(css, /body \{[^}]*letter-spacing: var\(--os-tracking-body, -0\.006em\); font-variant-numeric: var\(--os-numbers, normal\);/);
    assert.match(parts, /\.kit-status \{[^}]*border-radius: var\(--os-radius-tag\)/);
    assert.match(css, /--os-radius-tag: var\(--os-radius-small, /);
  });

  test("an update that adds a website an Owner names says so as a new permission", () => {
    const files = (version: string, http: unknown) => ({ "manifest.json": JSON.stringify({ contractVersion: "0.7", name: "reader", displayName: "Reader", version, description: "Reads.", author: { name: "morshedgit" }, scopes: ["http.read"], actions: [], http }), "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }), "worker.ts": "export default {};" });
    const own = { allowedHosts: [], website: { label: "Your blog" } };
    const card = textContent(bundleView(files("1.0.0", { allowedHosts: ["example.com"] }), files("1.1.0", own)));
    assert.match(card, /websites, keys or events changed\. They need your consent/);
    assert.match(card, /One website of your own.*Written by the plugin: which websiteYour blog.* new/);
    assert.doesNotMatch(card, /No new permissions\./);
    assert.match(textContent(bundleView(files("1.1.0", own), files("1.2.0", own))), /No new permissions\./);
  });

  test("the sign-off card says what a design kit and pages in the menu do", () => {
    const manifest = { contractVersion: "0.7", name: "looks", displayName: "Looks", version: "1.0.0", description: "Parts.", author: { name: "morshedgit" }, scopes: [], kit: true, experiences: [{ id: "tour", title: "Tour", mount: "page", menu: { section: "Marketing" } }] };
    const files = { "manifest.json": JSON.stringify(manifest), "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "facts", title: "Facts", menu: { section: "Contacts" }, components: [] }] }), "kit.css": ".kit-a{color:red}", "worker.ts": "export default {};", "experiences/tour.js": "" };
    const card = textContent(bundleView(null, files));
    assert.match(card, /Approving makes it the active design kit for everyone/);
    assert.match(card, /Its pages in the menu.*Facts, under Contacts/);
    assert.match(card, /Adds a page of its own to the menu, under Marketing: /);
    assert.doesNotMatch(card, /always one press away/);
  });

  test("the rules the approval cards and every screen use point at the theme's values", () => {
    for (const [name, os] of [["--bg", "--os-bg"], ["--fg", "--os-text"], ["--card", "--os-surface"], ["--accent", "--os-accent"], ["--bad", "--os-danger"], ["--ok", "--os-success"], ["--line", "--os-border"], ["--radius", "--os-radius"]]) assert.match(css, new RegExp(`${name}: var\\(${os}\\);`), name);
    assert.match(css, /font-family: var\(--os-font\);/);
    assert.match(css, /h1, h2, h3, h4 \{[^}]*font-family: var\(--os-font-heading\)/);
    const page = readFileSync(new URL("../src/pages/index.astro", import.meta.url), "utf8");
    assert.match(page, /<link rel="stylesheet" id="os-theme" href="\/api\/theme\.css" \/>/);
  });
});
