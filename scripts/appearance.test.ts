// Issue #259 (docs/kernel.md section 26, docs/contract.md section 3): themes
// and layouts from plugins, against the real kernel. A theme's values reach
// the app's stylesheet and every View frame as --os-* variables in both
// modes; a low-contrast theme is refused; the Owner chooses the active
// theme and layout, an uninstall gives them back; a layout shows a kind's
// list as a board; the install card's sample frame is drawn by the kernel.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { AA, AREA_ICONS, contrast, DEFAULT_THEME, DENSITIES, googleFontsHref, LIST_VIEWS, NUMBER_STYLES, OPTIONAL_COLORS, PRIMARY_BUTTONS, softTint, THEME_COLORS, THEME_MODES, themeCss, themeProblems, themeVars, trackingEm, SHADOW_LEVELS, SPACE_STEPS, TYPE_STEPS, type ThemeDecl } from "../contract/v0/theme.ts";
import { appStylesheet } from "../worker/kernel/appearance.ts";
import { readCatalog } from "./catalog.ts";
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
    // The person's light or dark choice comes in the address and is the
    // frame root's data-mode (issue #280); any other word is left out.
    assert.match(view, /^<!DOCTYPE html><html><head>/);
    assert.match(String((await A.get("/plugins/deals/views/look?mode=dark", staff)).body), /^<!DOCTYPE html><html data-mode="dark"><head>/);
    assert.match(String((await A.get("/plugins/deals/views/look?mode=light", staff)).body), /^<!DOCTYPE html><html data-mode="light"><head>/);
    assert.match(String((await A.get('/plugins/deals/views/look?mode="><script>', staff)).body), /^<!DOCTYPE html><html><head>/);
  });

  test("installing one makes it active: colours, fonts and radius in both modes, for the app (signed out too) and every View", async () => {
    await install(themeBundle("ocean", OCEAN));
    const sheet = await css();
    // :root:root:root outweighs the app's own :root and :root[data-mode], whatever loads first.
    assert.match(sheet, /^@import url\("https:\/\/fonts\.googleapis\.com\/css2\?family=Atkinson\+Hyperlegible:wght@400&display=swap"\);/);
    assert.match(sheet, /:root:root:root \{[^}]*--os-bg: #f6fbff;[^}]*--os-accent: #0b5cad;[^}]*--os-font: "Atkinson Hyperlegible", system-ui, sans-serif;[^}]*--os-radius: 4px;/);
    assert.match(sheet, /@media \(prefers-color-scheme: dark\) \{ :root:root:root\[data-mode="system"\], :root:root:root:not\(\[data-mode\]\) \{[^}]*--os-bg: #07131f;[^}]*--os-accent: #7cc0ff;/);
    // The names the app's rules use (approval cards included) follow.
    assert.match(sheet, /--accent-soft: #[0-9a-f]{6};/);
    const view = String((await A.get("/plugins/deals/views/look", staff)).body);
    assert.match(view, /--os-accent: #0b5cad;/);
    assert.match(view, /prefers-color-scheme: dark\) \{ :root\[data-mode="system"\], :root:not\(\[data-mode\]\) \{[^}]*--os-accent: #7cc0ff;/);
    const a = (await A.get("/appearance", staff)).body;
    assert.equal(a.theme.plugin, "ocean");
    assert.deepEqual(a.themes, [{ name: "ocean", displayName: "Theme ocean" }]);
  });

  test("under /?plain a frame, the lists and the sign-in page get no plugin's look; what is chosen stays", async () => {
    const plain = { ...staff, cookie: `${staff.cookie}; os_plain=1` };
    const view = String((await A.get("/plugins/deals/views/look", plain)).body);
    assert.match(view, new RegExp(`--os-accent: ${DEFAULT_THEME.colors.light.accent};`));
    assert.doesNotMatch(view, /#0b5cad/);
    assert.match(String((await A.get("/kit/sample", staff)).body), /#0b5cad/);
    assert.doesNotMatch(String((await A.get("/kit/sample", plain)).body), /#0b5cad/);
    assert.equal((await A.get("/appearance", plain)).body.theme.plugin, "ocean", "Settings, Appearance still shows the choice");
    assert.match(await css(), /#0b5cad/, "the shared stylesheet is never the plain one, since it is cached");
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
    // Issue #428 (F-09): no wildcard; the theme's fonts only from the one
    // font host the app allows.
    assert.equal(r.headers.get("content-security-policy"), "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
    assert.match(String(r.body), /Light[\s\S]*Dark/);
    assert.match(String(r.body), /#0b5cad/);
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
        for (const [tint, fgs] of [["--os-accent-soft", ["--os-text", "--os-accent"]], ["--os-danger-soft", ["--os-text", "--os-danger"]], ["--os-success-soft", ["--os-text", "--os-success"]], ["--os-fill", ["--os-text"]], ["--os-warning-soft", ["--os-text", "--os-warning"]]] as const) for (const fg of fgs) on(v[fg], v[tint]);
      }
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
  test("whether a theme reads well is guidance, not a check: only a value's type is", () => {
    const c = OCEAN.colors;
    for (const t of [{ ...OCEAN, colors: { ...c, dark: { ...c.dark, muted: "#333333" } } }, { ...OCEAN, colors: { light: c.dark, dark: c.light } }, { ...OCEAN, radius: "99px", type: { base: "2px" }, space: { md: "96px" }, tracking: { body: "0.2em" } }, { ...OCEAN, buttons: { primary: "ink" }, colors: { ...c, light: { ...c.light, warning: "#f0c000", canvas: "#7a8a99" } } }]) assert.deepEqual(validateBundle(themeBundle("own", t as ThemeDecl)).errors, []);
  });

  test("values are checked by type: no url(), no selectors, no alpha colours", () => {
    const bad = (patch: Record<string, unknown>) => validateBundle(themeBundle("bad", { ...OCEAN, ...patch })).errors.map((e) => e.code);
    assert.ok(bad({ radius: "url(https://example.com/x)" }).some((c) => c.startsWith("schema.")));
    assert.ok(bad({ fonts: { body: "x; } body { display: none" } }).includes("manifest.theme"));
    assert.ok(bad({ colors: { ...OCEAN.colors, light: { ...OCEAN.colors.light, text: "#0b1f3300" } } }).some((c) => c.startsWith("schema.")));
    assert.ok(bad({ shadows: { md: "0 0 0 9999px red" } }).includes("manifest.theme"));
    assert.ok(bad({ logo: "https://example.com/logo.png" }).some((c) => c.startsWith("schema.")));
    assert.ok(validateBundle(themeBundle("ok", OCEAN)).ok);
  });

  test("the app's warning and diff tints follow the theme, so none is a fixed light colour under its text", () => {
    const css = appStylesheet(OCEAN);
    for (const name of ["--os-warning", "--os-warning-soft", "--add", "--del"]) assert.match(css, new RegExp(`${name}: #[0-9a-f]{6};[^]*@media[^]*${name}: #[0-9a-f]{6};`), name);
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

// Issue #277: the rest of the skin. Every token optional; existing themes
// validate and look as before.
const SKIN: ThemeDecl = {
  ...OCEAN,
  mode: "dark",
  colors: { light: { ...OCEAN.colors.light, warning: "#8a4b00", canvas: "#eef5fb", borderStrong: "#5b7189" }, dark: { ...OCEAN.colors.dark, warning: "#f2b84b", canvas: "#0a1a29", borderStrong: "#5d7a96" } },
  buttons: { primary: "ink" },
  density: "compact",
  tracking: { heading: "-0.02em", body: "0.01em" },
  numbers: "tabular",
  radiusSmall: "2px",
};
// The rule whose selector list is `selector`, outside any media query.
const rule = (sheet: string, selector: string) => sheet.split("\n").find((l) => l.startsWith(`${selector} {`)) ?? "";

describe("the rest of the skin (issue #277)", () => {
  test("a theme sets dark by default, ink buttons, an amber waiting colour and compact density, without any change to the app's CSS", async () => {
    assert.deepEqual(validateBundle(themeBundle("skin", SKIN)).errors, []);
    await install(themeBundle("skin", SKIN));
    const sheet = await css();
    // Dark when the person chose dark or chose nothing; light only when they chose light.
    const dark = rule(sheet, ':root:root:root[data-mode="dark"], :root:root:root:not([data-mode])');
    assert.match(dark, /--os-bg: #07131f;[^}]*--os-warning: #f2b84b;[^}]*--os-canvas: #0a1a29;[^}]*--os-border-strong: #5d7a96;[^}]*--os-primary: #e8f2fb;[^}]*--os-on-primary: #07131f;[^}]*--os-row-menu: 32px;[^}]*--os-row-button: 34px;[^}]*--os-row-input: 38px;[^}]*--os-cell-pad: 6px;[^}]*--os-tracking-heading: -0.02em;[^}]*--os-tracking-body: 0.01em;[^}]*--os-numbers: tabular-nums;[^}]*--os-radius-small: 2px;[^}]*--field-line: #5d7a96;[^}]*color-scheme: dark;/);
    assert.match(rule(sheet, ":root:root:root"), /--os-bg: #f6fbff;[^}]*--os-warning: #8a4b00;[^}]*color-scheme: light;/);
    // The device's setting counts only when the person chose to follow it.
    assert.match(sheet, /@media \(prefers-color-scheme: dark\) \{ :root:root:root\[data-mode="system"\] \{/);
    // A View frame is dark by default too.
    const view = String((await A.get("/plugins/deals/views/look", staff)).body);
    assert.match(view, /:root\[data-mode="dark"\], :root:not\(\[data-mode\]\) \{[^}]*--os-bg: #07131f;/);
    // A frame keeps the browser's own canvas: an email or a View with fixed colours stays readable.
    assert.doesNotMatch(view, /(?<!prefers-)color-scheme:/);
    assert.equal((await A.get("/appearance", staff)).body.theme.mode, "dark");
    assert.equal((await A.post("/appearance", { slot: "theme", plugin: null }, owner)).status, 200);
  });

  test("mode: a light theme stays light on a dark device unless the person chose otherwise; the default follows the device", () => {
    const light = themeCss({ ...OCEAN, mode: "light" });
    assert.doesNotMatch(light, /:not\(\[data-mode\]\)/);
    assert.match(light, /^:root\[data-mode="dark"\] \{/m);
    const system = themeCss(OCEAN);
    assert.match(system, /@media \(prefers-color-scheme: dark\) \{ :root\[data-mode="system"\], :root:not\(\[data-mode\]\) \{/);
    assert.match(themeCss({ ...OCEAN, mode: "dark" }), /^:root\[data-mode="dark"\], :root:not\(\[data-mode\]\) \{/m);
  });

  test("existing themes validate unchanged and keep their look: text on a soft amber for waiting, the muted border, no canvas panel", () => {
    assert.deepEqual(validateBundle(themeBundle("ocean", OCEAN)).errors, []);
    for (const mode of ["light", "dark"] as const) {
      const v = themeVars(OCEAN, mode);
      const p = OCEAN.colors[mode];
      assert.equal(v["--os-warning"], p.text);
      assert.equal(v["--os-warning-soft"], softTint("#d99a00", p.surface, 0.18, [p.text]));
      assert.equal(v["--os-border-strong"], p.muted);
      assert.equal(v["--os-canvas"], p.surface);
      assert.equal(v["--os-primary"], p.accent);
      assert.equal(v["--os-row-menu"], "44px");
      for (const k of ["--os-tracking-heading", "--os-tracking-body", "--os-numbers", "--os-radius-small"]) assert.equal(v[k], undefined, k);
    }
    assert.doesNotMatch(appStylesheet(OCEAN), /--field-line|--canvas-bg|--primary-mix/);
    // The app's own values pass the new checks too.
    assert.deepEqual(themeProblems(DEFAULT_THEME as unknown as ThemeDecl), []);
  });

  test("the new tokens are checked by type", () => {
    const codes = (patch: Record<string, unknown>) => validateBundle(themeBundle("bad", { ...OCEAN, ...patch })).errors.map((e) => e.code);
    assert.ok(codes({ mode: "auto" }).some((c) => c.startsWith("schema.")));
    assert.ok(codes({ density: "tight" }).some((c) => c.startsWith("schema.")));
    assert.ok(codes({ numbers: "oldstyle" }).some((c) => c.startsWith("schema.")));
    assert.ok(codes({ buttons: { primary: "ghost" } }).some((c) => c.startsWith("schema.")));
    assert.ok(codes({ tracking: { body: "2px" } }).some((c) => c.startsWith("schema.")));
    assert.ok(codes({ colors: { ...OCEAN.colors, dark: { ...OCEAN.colors.dark, canvas: "red" } } }).some((c) => c.startsWith("schema.")));
    assert.equal(trackingEm("-0.05em"), -0.05);
    assert.equal(trackingEm("0.051px"), null);
  });

  test("the schema's enums are the table's", () => {
    const schema = JSON.parse(readFileSync(new URL("../contract/v0/manifest.schema.json", import.meta.url), "utf8"));
    const theme = schema.properties.theme.properties;
    assert.deepEqual(theme.mode.enum, [...THEME_MODES]);
    assert.deepEqual(theme.buttons.properties.primary.enum, [...PRIMARY_BUTTONS]);
    assert.deepEqual(theme.density.enum, [...DENSITIES]);
    assert.deepEqual(theme.numbers.enum, [...NUMBER_STYLES]);
    for (const mode of ["light", "dark"]) assert.deepEqual(Object.keys(theme.colors.properties[mode].properties), [...THEME_COLORS, ...OPTIONAL_COLORS]);
  });
});

describe("the app's own design kit", () => {
  test("as the catalog has it, it adds nothing to the app's screens; edited, it does", async () => {
    const kit = readCatalog().find((c) => c.name === "design-kit")!.bundle;
    await install(kit);
    assert.doesNotMatch(await css(), /@layer kit/);
    const m = JSON.parse(kit["manifest.json"]);
    const up = await k.post("/test/plugins/design-kit/upgrade", { bundle: { ...kit, "manifest.json": JSON.stringify({ ...m, version: "9.0.0" }), "kit.css": `${kit["kit.css"]}\n.kit-box{border-width:9px}` } });
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal((await k.post(`/test/approvals/${up.body.ticket.approvalId}/approve`, { userId: owner.user.id })).status, 200);
    assert.match(await css(), /@layer kit \{[\s\S]*border-width:9px/);
  });
});
