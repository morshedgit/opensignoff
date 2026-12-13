// Issue #259 (docs/kernel.md section 26, docs/contract.md section 3): themes
// and layouts from plugins, against the real kernel. A theme's values reach
// the app's stylesheet and every View frame as --os-* variables in both
// modes; a low-contrast theme is refused; the Owner chooses the active
// theme and layout, an uninstall gives them back; a layout shows a kind's
// list as a board; the install card's sample frame is drawn by the kernel.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { AREA_ICONS, contrast, DEFAULT_THEME, googleFontsHref, LIST_VIEWS, themeVars, SHADOW_LEVELS, SPACE_STEPS, TYPE_STEPS, type ThemeDecl } from "../contract/v0/theme.ts";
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
    assert.match(sheet, /^@import url\("https:\/\/fonts\.googleapis\.com\/css2\?family=Atkinson\+Hyperlegible:wght@400&display=swap"\);/);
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

describe("review fixes", () => {
  test("theme.css is cached for a minute, and Google Fonts are asked for at weight 400 only", async () => {
    const r = await A.get("/theme.css");
    assert.equal(r.headers.get("cache-control"), "public, max-age=60");
    assert.match(googleFontsHref(OCEAN) ?? "", /family=Atkinson\+Hyperlegible:wght@400&display=swap$/);
  });

  test("a symbol or redaction font is refused, in a stack or from Google Fonts", () => {
    for (const body of ["Wingdings, sans-serif", '"Webdings"', "Symbol", "Flow Block", '"Redacted Script", serif', '"Libre Barcode 39", sans-serif']) {
      const r = validateBundle(themeBundle("sym", { ...OCEAN, fonts: { body } }));
      assert.ok(r.errors.some((e) => e.code === "manifest.theme" && e.path === "/theme/fonts/body"), body);
    }
    const g = validateBundle(themeBundle("sym", { ...OCEAN, fonts: { google: ["Flow Circular"] } }));
    assert.ok(g.errors.some((e) => e.path === "/theme/fonts/google/0"), JSON.stringify(g.errors));
    assert.ok(validateBundle(themeBundle("ok", { ...OCEAN, fonts: { body: '"Segoe UI Symbol", Inter, sans-serif' } })).ok, "a name that only contains Symbol is fine");
  });

  test("the sign-off card, its decision and Settings, Appearance keep the kernel's fonts, which no theme sets", () => {
    const shell = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    assert.match(shell, /\.approval-line, \.decision, #appearance[^{]*\{ font-family: var\(--kernel-font\); \}/);
    assert.doesNotMatch(appStylesheet({ ...OCEAN, fonts: { body: "Papyrus" } }), /--kernel-/);
  });

  test("a layout may not name an area after the app's own sections, in any case", () => {
    for (const name of ["Approvals", "settings", "HOME"]) {
      const r = validateBundle(themeBundle("lay", undefined, { layout: { sections: [{ name }] } }));
      assert.ok(r.errors.some((e) => e.code === "manifest.layout"), `${name}: ${JSON.stringify(r.errors)}`);
    }
    for (const icon of ["check", "home", "puzzle", "sliders"]) assert.equal(validateBundle(themeBundle("lay", undefined, { layout: { sections: [{ name: "Sales", icon }] } })).ok, false, icon);
  });

  test("text on every derived tint reaches AA, even for a theme whose colours sit close to the limit", () => {
    // Accent and danger just above 4.5:1 on the surface: the default mix
    // would pull them under, so the tints are made fainter.
    const tight: ThemeDecl = { ...OCEAN, colors: { light: { ...OCEAN.colors.light, accent: "#2f6fa8", danger: "#c0392b", muted: "#5f6f7f" }, dark: OCEAN.colors.dark } };
    assert.ok(validateBundle(themeBundle("tight", tight)).ok, JSON.stringify(validateBundle(themeBundle("tight", tight)).errors));
    for (const t of [OCEAN, tight, DEFAULT_THEME]) {
      for (const mode of ["light", "dark"] as const) {
        const v = themeVars(t, mode);
        const on = (fg: string, bg: string) => assert.ok(contrast(fg, bg) >= 4.5, `${mode} ${fg} on ${bg}: ${contrast(fg, bg).toFixed(2)}`);
        for (const [tint, fgs] of [["--os-accent-soft", ["--os-text", "--os-accent"]], ["--os-danger-soft", ["--os-text", "--os-danger"]], ["--os-success-soft", ["--os-text", "--os-success"]], ["--os-fill", ["--os-text"]]] as const) for (const fg of fgs) on(v[fg], v[tint]);
      }
      const warnBg = [...appStylesheet(t).matchAll(/--warn-bg: (#[0-9a-f]{6})/g)].map((m) => m[1]);
      assert.equal(warnBg.length, 2);
      on2(t.colors.light.text, warnBg[0]);
      on2(t.colors.dark.text, warnBg[1]);
    }
    function on2(fg: string, bg: string) {
      assert.ok(contrast(fg, bg) >= 4.5, `${fg} on ${bg}`);
    }
  });

  test("a logo must be an image file of the workspace when the install is asked for", async () => {
    const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
    const missing = await k.post("/test/plugins/install", { bundle: themeBundle("logo", { ...OCEAN, logo: "00000000-0000-4000-8000-000000000000" }) });
    assert.equal(missing.status, 422, JSON.stringify(missing.body));
    assert.match(JSON.stringify(missing.body.errors), /\/theme\/logo.*not a file of this workspace/);
    const pdf = await A.upload(owner, Buffer.from("%PDF-1.4\n%%EOF\n"), "a.pdf");
    assert.equal(pdf.status, 201, JSON.stringify(pdf.body));
    const notImage = await k.post("/test/plugins/install", { bundle: themeBundle("logo", { ...OCEAN, logo: pdf.body.file.id }) });
    assert.equal(notImage.status, 422);
    assert.match(JSON.stringify(notImage.body.errors), /application\/pdf file/);
    const png = await A.upload(owner, PNG, "logo.png");
    assert.equal(png.status, 201, JSON.stringify(png.body));
    const ok = await k.post("/test/plugins/install", { bundle: themeBundle("logo", { ...OCEAN, logo: png.body.file.id }) });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    await k.post(`/test/approvals/${ok.body.ticket.approvalId}/withdraw`, { userId: owner.user.id });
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
