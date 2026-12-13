// Issue #259 (docs/kernel.md section 26, docs/contract.md section 3): themes
// and layouts from plugins, against the real kernel. A theme's values reach
// the app's stylesheet and every View frame as --os-* variables in both
// modes; a low-contrast theme is refused; the Owner chooses the active
// theme and layout, an uninstall gives them back; a layout shows a kind's
// list as a board; the install card's sample frame is drawn by the kernel.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { AREA_ICONS, DEFAULT_THEME, LIST_VIEWS, SHADOW_LEVELS, SPACE_STEPS, TYPE_STEPS, type ThemeDecl } from "../contract/v0/theme.ts";
import { appStylesheet } from "../worker/kernel/appearance.ts";
import { existsSync, readFileSync } from "node:fs";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;

const input = { type: "object", additionalProperties: false, properties: { id: { type: "string" } } };
export const OCEAN: ThemeDecl = {
  colors: {
    light: { background: "#f6fbff", surface: "#ffffff", text: "#0b1f33", muted: "#3d5368", accent: "#0b5cad", danger: "#a1191b", success: "#1b6b3a", border: "#c9d8e6" },
    dark: { background: "#07131f", surface: "#0e2133", text: "#e8f2fb", muted: "#a9bfd3", accent: "#7cc0ff", danger: "#ff9c94", success: "#7fd6a0", border: "#22405c" },
  },
  fonts: { body: '"Atkinson Hyperlegible", system-ui, sans-serif', google: ["Atkinson Hyperlegible"] },
  radius: "4px",
};

function themeBundle(name: string, theme: unknown, extra: Record<string, unknown> = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({ contractVersion: "0.7", name, displayName: `Theme ${name}`, version: "1.0.0", description: "A theme.", author: { name: "morshedgit" }, scopes: [], actions: [], theme, ...extra }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": "export default { actions: {} };",
  };
}

// A plugin with a kind that has a status field, and a View that uses the
// theme's variables.
const boardKit: Bundle = {
  "manifest.json": JSON.stringify({
    contractVersion: "0.7",
    name: "deals",
    displayName: "Deals",
    version: "1.0.0",
    description: "Deals with a stage.",
    author: { name: "morshedgit" },
    scopes: ["store.write"],
    store: { kinds: [{ name: "deal", title: "Deal", plural: "Deals", menu: { section: "Sales" }, list: { columns: ["amount"], status: "stage" }, fields: [{ name: "amount", title: "Amount", type: "number" }, { name: "stage", title: "Stage", type: "choice", options: ["new", "won", "lost"] }] }] },
    actions: [{ name: "look", kind: "query", description: "A themed screen.", inputSchema: input }],
  }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [{ id: "main", title: "Main", components: [{ type: "View", id: "look", title: "Look", source: "look" }] }] }),
  "worker.ts": 'export default { actions: { async look() { return { html: "<p style=\\"color: var(--os-accent)\\">Hi</p>" }; } } };',
};

async function install(bundle: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
}

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  staff = await A.addUser(owner, "staff", "staff@example.test");
  await install(boardKit);
});

after(async () => {
  await k?.stop();
});

const css = async () => {
  const r = await A.get("/theme.css");
  assert.equal(r.status, 200);
  return String(r.body);
};
const sample = (t: unknown) => `/theme/sample?t=${Buffer.from(JSON.stringify(t)).toString("base64url")}`;

describe("a theme plugin", () => {
  test("with no theme, the stylesheet is empty and a View frame gets the app's own values", async () => {
    assert.doesNotMatch(await css(), /--os-/);
    const view = String((await A.get("/plugins/deals/views/look", staff)).body);
    assert.match(view, new RegExp(`--os-accent: ${DEFAULT_THEME.colors.light.accent};`));
    assert.match(view, /<p style="color: var\(--os-accent\)">Hi<\/p>/);
  });

  test("installing one makes it active: colours, fonts and radius in both modes, for the app (signed out too) and every View", async () => {
    await install(themeBundle("ocean", OCEAN));
    const sheet = await css();
    // :root:root outweighs the app's own :root, whatever loads first.
    assert.match(sheet, /^@import url\("https:\/\/fonts\.googleapis\.com\/css2\?family=Atkinson\+Hyperlegible:wght@400;600&display=swap"\);/);
    assert.match(sheet, /:root:root \{[^}]*--os-bg: #f6fbff;[^}]*--os-accent: #0b5cad;[^}]*--os-font: "Atkinson Hyperlegible", system-ui, sans-serif;[^}]*--os-radius: 4px;/);
    assert.match(sheet, /@media \(prefers-color-scheme: dark\) \{ :root:root \{[^}]*--os-bg: #07131f;[^}]*--os-accent: #7cc0ff;/);
    // The names the app's rules use (approval cards included) follow.
    assert.match(sheet, /--accent-soft: #[0-9a-f]{6};/);
    const view = String((await A.get("/plugins/deals/views/look", staff)).body);
    assert.match(view, /--os-accent: #0b5cad;/);
    assert.match(view, /prefers-color-scheme: dark\) \{ :root \{[^}]*--os-accent: #7cc0ff;/);
    const a = (await A.get("/appearance", staff)).body;
    assert.equal(a.theme.plugin, "ocean");
    assert.deepEqual(a.themes, [{ name: "ocean", displayName: "Theme ocean" }]);
  });

  test("only an Owner chooses; back to the app's own and again", async () => {
    assert.equal((await A.post("/appearance", { slot: "theme", plugin: null }, staff)).status, 403);
    assert.equal((await A.post("/appearance", { slot: "theme", plugin: "deals" }, owner)).status, 404);
    assert.equal((await A.post("/appearance", { slot: "theme", plugin: null }, owner)).status, 200);
    assert.doesNotMatch(await css(), /--os-/);
    assert.equal((await A.get("/appearance", owner)).body.theme, null);
    assert.equal((await A.post("/appearance", { slot: "theme", plugin: "ocean" }, owner)).status, 200);
    assert.match(await css(), /--os-bg: #f6fbff;/);
  });

  test("the install card's sample is drawn by the kernel in a sealed frame; a bad theme is not drawn", async () => {
    const r = await A.get(sample(OCEAN), staff);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /^sandbox; default-src 'none'/);
    assert.match(String(r.body), /Light[\s\S]*Dark/);
    assert.match(String(r.body), /#0b5cad/);
    const low = { ...OCEAN, colors: { ...OCEAN.colors, light: { ...OCEAN.colors.light, text: "#cccccc" } } };
    assert.match(String((await A.get(sample(low), staff)).body), /cannot be shown/);
    assert.match(String((await A.get(sample({ ...OCEAN, radius: "url(x)" }), staff)).body), /cannot be shown/);
    assert.equal((await A.get(sample(OCEAN))).status, 401);
  });

  test("uninstalling the theme gives the app its own look back", async () => {
    const res = await A.post("/plugins/ocean/uninstall", { deleteData: true }, owner);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.doesNotMatch(await css(), /--os-/);
    assert.equal((await A.get("/appearance", owner)).body.theme, null);
  });
});

describe("contrast and types", () => {
  test("a low-contrast theme is refused, naming the colour and the ratio", () => {
    const low = { ...OCEAN, colors: { ...OCEAN.colors, dark: { ...OCEAN.colors.dark, muted: "#333333" } } };
    const r = validateBundle(themeBundle("low", low));
    assert.equal(r.ok, false);
    const e = r.errors.find((x) => x.code === "manifest.theme-contrast");
    assert.ok(e, JSON.stringify(r.errors));
    assert.equal(e.path, "/theme/colors/dark/muted");
    assert.match(e.message, /WCAG AA needs at least 4\.5:1/);
  });

  test("values are checked by type: no url(), no selectors, no alpha colours, lengths within bounds", () => {
    const bad = (patch: Record<string, unknown>) => validateBundle(themeBundle("bad", { ...OCEAN, ...patch })).errors.map((e) => e.code);
    assert.ok(bad({ radius: "url(https://example.com/x)" }).some((c) => c.startsWith("schema.")));
    assert.ok(bad({ radius: "99px" }).includes("manifest.theme"));
    assert.ok(bad({ type: { base: "2px" } }).includes("manifest.theme"));
    assert.ok(bad({ fonts: { body: "x; } body { display: none" } }).includes("manifest.theme"));
    assert.ok(bad({ colors: { ...OCEAN.colors, light: { ...OCEAN.colors.light, text: "#0b1f3300" } } }).some((c) => c.startsWith("schema.")));
    assert.ok(bad({ shadows: { md: "0 0 0 9999px red" } }).includes("manifest.theme"));
    assert.ok(bad({ logo: "https://example.com/logo.png" }).some((c) => c.startsWith("schema.")));
    assert.ok(bad({ space: { md: "96px" } }).includes("manifest.theme"));
    assert.ok(validateBundle(themeBundle("ok", OCEAN)).ok);
  });

  test("an inverted palette is refused: light mode is a light page, dark mode a dark one", () => {
    // Passes AA everywhere, but swaps the modes, so the browser's own light
    // controls and the app's tints would sit under light text.
    const inverted = { ...OCEAN, colors: { light: OCEAN.colors.dark, dark: OCEAN.colors.light } };
    const errs = validateBundle(themeBundle("inv", inverted)).errors.filter((e) => e.code === "manifest.theme-contrast");
    assert.deepEqual(errs.map((e) => e.path).sort(), ["/theme/colors/dark/background", "/theme/colors/light/background"]);
  });

  test("the app's warning and diff tints follow the theme, so none is a fixed light colour under its text", () => {
    const css = appStylesheet(OCEAN);
    for (const name of ["--warn", "--warn-bg", "--add", "--del"]) assert.match(css, new RegExp(`${name}: #[0-9a-f]{6};[^]*@media[^]*${name}: #[0-9a-f]{6};`), name);
  });

  test("the schema's enums and bounds are the table's: icons, list views, steps", () => {
    const schema = JSON.parse(readFileSync(new URL("../contract/v0/manifest.schema.json", import.meta.url), "utf8"));
    const layout = schema.properties.layout.properties;
    assert.deepEqual(layout.sections.items.properties.icon.enum, [...AREA_ICONS]);
    assert.deepEqual(schema.$defs.listView.enum, [...LIST_VIEWS]);
    const theme = schema.properties.theme.properties;
    assert.deepEqual(Object.keys(theme.type.properties), [...TYPE_STEPS]);
    assert.deepEqual(Object.keys(theme.space.properties), [...SPACE_STEPS]);
    assert.deepEqual(Object.keys(theme.shadows.properties), [...SHADOW_LEVELS]);
    for (const i of AREA_ICONS) assert.ok(existsSync(new URL(`../src/styles/icons/${i}.svg`, import.meta.url)), `${i}.svg`);
    const shell = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    for (const i of AREA_ICONS) assert.ok(shell.includes(`.ic-${i}`), `.ic-${i}`);
  });
});

describe("a layout plugin", () => {
  test("shows a kind as a board and orders the menu areas; the kind's own list stays a table without it", async () => {
    const before = (await A.get("/kinds", staff)).body.kinds.find((x: { name: string }) => x.name === "deals.deal");
    assert.equal(before.list.view, undefined);
    await install(themeBundle("arrange", undefined, { layout: { sections: [{ name: "Sales", icon: "tag" }, { name: "Marketing" }], lists: [{ kind: "deals.deal", view: "board" }] } }));
    const kind = (await A.get("/kinds", staff)).body.kinds.find((x: { name: string }) => x.name === "deals.deal");
    assert.equal(kind.list.view, "board");
    const a = (await A.get("/appearance", staff)).body;
    assert.equal(a.layout.plugin, "arrange");
    assert.deepEqual(a.layout.sections, [{ name: "Sales", icon: "tag" }, { name: "Marketing" }]);
    assert.equal((await A.post("/appearance", { slot: "layout", plugin: null }, owner)).status, 200);
    assert.equal((await A.get("/kinds", staff)).body.kinds.find((x: { name: string }) => x.name === "deals.deal").list.view, undefined);
  });

  test("a board needs a status field", () => {
    const m = JSON.parse(boardKit["manifest.json"]);
    delete m.store.kinds[0].list.status;
    m.store.kinds[0].list.view = "board";
    const r = validateBundle({ ...boardKit, "manifest.json": JSON.stringify(m) });
    assert.ok(r.errors.some((e) => e.path === "/store/kinds/0/list/view"), JSON.stringify(r.errors));
  });
});
