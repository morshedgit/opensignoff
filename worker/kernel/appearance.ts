// The app's look and layout from plugins (issue #259, docs/kernel.md
// section 25). A plugin may declare a theme (design values) and a layout
// (the order and icons of menu sections, the Home cards, how kinds' lists
// are shown), or a design kit (kit.css, for what plugins draw). One theme and one layout are active at a time, and the Owner
// chooses them: installing a plugin that declares one makes it the active
// one (an Owner approved that install), and Settings, Appearance switches
// between the installed ones or back to the app's own.
//
// What is stored is only which plugin fills each slot (table `appearance`,
// schema.ts). The values are read from the installed
// manifest (the D1 registry) each time, so an upgrade's new values apply
// once it is approved, and a plugin that is uninstalled or no longer
// declares one leaves its slot empty.
export { kindWithLayout } from "../../contract/v0/theme.ts";
import { COLOR_VAR, googleFontsHref, OPTIONAL_COLORS, THEME_COLORS, themeCss, themeProblems, themeVars, type LayoutDecl, type ThemeDecl } from "../../contract/v0/theme.ts";
import { fillItems, SCREENS, templateProblem, type Block, type ScreensDecl, type TemplateNode } from "../../contract/v0/screens.ts";
import { KIT_FILE, KIT_PARTS_FILE, type BundleError, type KitPart, type Manifest } from "../../contract/v0/validate.ts";
import { plugins, type KernelEnv } from "./env.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { getFile, RASTER_TYPES } from "./media.ts";
import { kitCssProblems, sanitizeCard } from "./card-sanitizer.ts";
import { CATALOG } from "./catalog-data.ts";

export type Slot = "theme" | "layout" | "kit";
export const SLOTS: readonly Slot[] = ["theme", "layout", "kit"];
export type Appearance = {
  theme: { plugin: string; displayName: string; version: string; theme: ThemeDecl } | null;
  layout: { plugin: string; displayName: string; layout: LayoutDecl } | null;
  // The design kit: a stylesheet for what plugins draw. Which plugin, never
  // what is in it.
  // `app`: it covers the app's own screens too.
  kit: { plugin: string; displayName: string; version: string; app: boolean } | null;
  // The installed plugins that declare one, for the Owner's choice.
  themes: { name: string; displayName: string }[];
  layouts: { name: string; displayName: string }[];
  kits: { name: string; displayName: string }[];
};

// The browser's cookie for /?plain (src/shell/app.ts): the app without what
// plugins say of its look. Only how a page is drawn hangs on it.
export const isPlain = (cookies: string | undefined): boolean => (cookies ?? "").split(";").some((x) => x.trim() === "os_plain=1");
export const withoutLook = (a: Appearance): Appearance => ({ ...a, theme: null, layout: null, kit: null });

const declares = (m: Manifest, slot: Slot) => m[slot] !== undefined;

export async function readAppearance(env: KernelEnv): Promise<Appearance> {
  const db = await database(env);
  const [rows, installed] = await Promise.all([db.prepare("SELECT slot, plugin FROM appearance").all<{ slot: Slot; plugin: string }>(), installedPlugins(env)]);
  const chosen = new Map(rows.results.map((r) => [r.slot, r.plugin]));
  // A theme is checked again before its values are written into CSS, so only
  // values of their type ever reach a stylesheet.
  const pick = (slot: Slot) => installed.find((p) => p.name === chosen.get(slot) && declares(p.manifest, slot) && (slot !== "theme" || themeProblems(p.manifest.theme!).length === 0));
  const t = pick("theme");
  const l = pick("layout");
  const k = pick("kit");
  const list = (slot: Slot) => installed.filter((p) => declares(p.manifest, slot)).map((p) => ({ name: p.name, displayName: p.displayName }));
  return {
    theme: t ? { plugin: t.name, displayName: t.displayName, version: t.manifest.version, theme: t.manifest.theme! } : null,
    layout: l ? { plugin: l.name, displayName: l.displayName, layout: l.manifest.layout! } : null,
    kit: k ? { plugin: k.name, displayName: k.displayName, version: k.manifest.version, app: k.manifest.kit === "app" } : null,
    themes: list("theme"),
    layouts: list("layout"),
    kits: list("kit"),
  };
}

export class AppearanceError extends Error {}

// The Owner's choice; null goes back to the app's own.
export async function chooseAppearance(env: KernelEnv, slot: Slot, plugin: string | null, by: string): Promise<void> {
  const db = await database(env);
  if (plugin === null) {
    await db.prepare("DELETE FROM appearance WHERE slot = ?").bind(slot).run();
    return;
  }
  const p = (await installedPlugins(env)).find((x) => x.name === plugin);
  if (!p || !declares(p.manifest, slot)) throw new AppearanceError(`No installed plugin named ${plugin} declares a ${slot}.`);
  await db
    .prepare("INSERT INTO appearance (slot, plugin, set_by, set_at) VALUES (?, ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET plugin = excluded.plugin, set_by = excluded.set_by, set_at = excluded.set_at")
    .bind(slot, plugin, by, new Date().toISOString())
    .run();
}

// A first install of a plugin that declares a theme or a layout makes it the
// active one: the Owner approved it for that.
export async function activateOnInstall(env: KernelEnv, manifest: Manifest): Promise<void> {
  for (const slot of SLOTS) if (declares(manifest, slot)) await chooseAppearance(env, slot, manifest.name, "install");
}

// A theme's logo must be a picture the workspace has: an existing file of a
// raster type (docs/kernel.md section 25). Checked when an install or
// upgrade is asked for; the file store keeps files, so it stays true.
export async function logoErrors(env: KernelEnv, manifest: Manifest): Promise<BundleError[]> {
  const id = manifest.theme?.logo;
  if (!id) return [];
  const file = await getFile(env, id);
  if (file && RASTER_TYPES.includes(file.contentType)) return [];
  return [{ code: "manifest.theme", file: "manifest.json", path: "/theme/logo", message: file ? `the logo is a ${file.contentType} file; it must be an image (PNG, JPEG, GIF, WebP or AVIF)` : "the logo is not a file of this workspace; upload the image first and use its id" }];
}

// Uninstall empties the plugin's slots.
export async function forgetAppearance(env: KernelEnv, plugin: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM appearance WHERE plugin = ?").bind(plugin).run();
}

// The app's stylesheet (GET /api/theme.css): the active theme's values over
// the app's own. `:root:root:root` outweighs the app's `:root` and its
// `:root[data-mode]` rules, whatever order the two load in. The derived
// names the app's stylesheet uses go along. The app's diff colours follow
// too, so no fixed light tint sits under a theme's text; the waiting colour
// (text on a soft amber without one), the strong border and the canvas are
// --os-* names shell.css points at (issue #277).
// `kit`: the active kit's stylesheet when it covers the app, as it is, in the
// layer kept for it: over the app's own parts, under what shell.css says of
// one place (!important outweighs that too).
export function appStylesheet(theme: ThemeDecl | null, kit = ""): string {
  const layer = kit ? `@layer base, parts, kit;\n@layer kit {\n${kit}\n}\n` : "";
  if (!theme) return layer || "/* The app's own look: no theme is active. */\n";
  const legacy = (mode: "light" | "dark"): Record<string, string> => {
    const v = themeVars(theme, mode);
    const own: Record<string, string> = {};
    // A theme's strong border is the inputs' and buttons' border, and its
    // canvas paints the content column; without them the app is as before.
    if (theme.colors[mode].borderStrong) own["--field-line"] = v["--os-border-strong"];
    if (theme.colors[mode].canvas) own["--canvas-bg"] = v["--os-canvas"];
    // An ink button lightens or darkens toward the page on hover, not toward
    // its own colour.
    if (theme.buttons?.primary === "ink") own["--primary-mix"] = v["--os-bg"];
    // The browser's own controls follow the mode. Only in the app's sheet: a
    // View frame or an email sample keeps the browser's default canvas.
    return { "--accent-soft": v["--os-accent-soft"], "--fill": v["--os-fill"], "--ok-bg": v["--os-success-soft"], "--bad-bg": v["--os-danger-soft"], "--add": v["--os-success-soft"], "--del": v["--os-danger-soft"], ...own, "color-scheme": mode };
  };
  // A theme's fonts are an @import, which only counts before any rule.
  return `${themeCss(theme, ":root:root:root", legacy)}${layer}`;
}

// The variables for a plugin View's frame, put in its head (api.ts): only
// custom properties, never a rule on the View's own elements, so a View
// that does not use them looks as it did.
// The design kit's rules follow the variables, so a View's own come last.
export function frameStyle(theme: ThemeDecl | null, kit = ""): string {
  return `<style>${themeCss(theme)}</style>${kit ? `<style>${kit}</style>` : ""}`;
}

// The active kit's stylesheet, "" without one. It passed kitErrors when its
// install was asked for; it is checked again as it is read. Kept by its text.
export const appKit = (): Record<string, string> => CATALOG.find((c) => c.name === "design-kit")?.bundle ?? {};
const kitCache = new Map<string, string>();
export async function kitCss(env: KernelEnv, a: Appearance): Promise<string> {
  if (!a.kit) return "";
  const own = (await plugins(env, a.kit.plugin).kitFiles())?.css;
  if (typeof own !== "string") return "";
  // A kit for the whole app may hold only the parts it changes: the rest are
  // the app's own, for what plugins draw as on the app's screens.
  const css = a.kit.app && a.kit.plugin !== "design-kit" ? `${appKit()[KIT_FILE] ?? ""}\n${own}` : own;
  const known = kitCache.get(css);
  if (known !== undefined) return known;
  const ok = kitCssProblems(own).length === 0;
  if (kitCache.size > 8) kitCache.clear();
  kitCache.set(css, ok ? css : "");
  return ok ? css : "";
}
// What the active kit adds to the app's own screens: its own rules alone,
// since the app's parts are there already. "" for a kit for plugins only, and
// for the app's own kit as this release has it.
export async function appKitCss(env: KernelEnv, a: Appearance): Promise<string> {
  if (!a.kit?.app) return "";
  const own = (await plugins(env, a.kit.plugin).kitFiles())?.css;
  return typeof own === "string" && own !== appKit()[KIT_FILE] && kitCssProblems(own).length === 0 ? own : "";
}

// Why a kit's stylesheet is refused, when its install or update is asked for.
export function kitErrors(files: Record<string, string>): BundleError[] {
  const css = files[KIT_FILE];
  if (css === undefined) return [];
  const out: BundleError[] = kitCssProblems(css).map((p) => ({ code: p.code, file: KIT_FILE, path: p.where, message: p.message }));
  const parts = files[KIT_PARTS_FILE];
  if (parts !== undefined) for (const message of readParts(parts).problems) out.push({ code: "kit.parts", file: KIT_PARTS_FILE, path: "", message });
  return out;
}

// A part's html, held to a card's rules. {{tone}} stands in a class, which a
// card's rules would refuse as it is written.
const TONE = "kit-tone-goes-here";
function partCard(html: string): ReturnType<typeof sanitizeCard> {
  const card = sanitizeCard(typeof html === "string" ? html.replaceAll("{{tone}}", TONE) : html);
  if (!card.ok) return card;
  return { ...card, html: card.html.replaceAll(TONE, "{{tone}}"), nodes: JSON.parse(JSON.stringify(card.nodes).replaceAll(TONE, "{{tone}}")) };
}

// parts.json: [{ name, title, use?, html }], each html held to a card's rules.
const MAX_PARTS = 60;
export function readParts(text: string): { parts: KitPart[]; problems: string[] } {
  const parts: KitPart[] = [];
  const problems: string[] = [];
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return { parts, problems: ["it is not JSON"] };
  }
  if (!Array.isArray(list) || list.length > MAX_PARTS) return { parts, problems: [`it is a list of at most ${MAX_PARTS} parts, each { name, title, use?, html }`] };
  const word = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;
  for (const [i, x] of (list as Record<string, unknown>[]).entries()) {
    const p = x as KitPart | null;
    if (!p || typeof p !== "object" || !/^kit-[a-z][a-z0-9-]{0,39}$/.test(String(p.name)) || !word(p.title, 60) || (p.use !== undefined && !word(p.use, 200))) {
      problems.push(`part ${i + 1} needs a name such as kit-card, a title and, if it has one, a short use`);
      continue;
    }
    const card = partCard(p.html);
    if (!card.ok) problems.push(`${p.name}: ${card.problems[0].message}`);
    else if (card.css) problems.push(`${p.name}: its styles belong in ${KIT_FILE}`);
    else if (p.for !== undefined && p.for !== "items") problems.push(`${p.name}: for is "items", or left out`);
    else {
      const why = p.for ? templateProblem(card.nodes) : null;
      if (why) problems.push(`${p.name}: ${why}`);
      else parts.push({ name: p.name, title: p.title, ...(p.use ? { use: p.use } : {}), ...(p.for ? { for: p.for } : {}), html: card.html });
    }
  }
  return { parts, problems };
}

// The components of the kit an arrangement draws pieces with (layout.screens,
// `as`), as checked templates; null when it uses none. One the kit does not have is left out: the app then draws the piece
// its own way.
export async function layoutParts(env: KernelEnv, a: Appearance): Promise<{ parts: Record<string, TemplateNode[]> } | null> {
  const names = new Set<string>();
  const walk = (blocks: readonly Block[]): void =>
    (Array.isArray(blocks) ? blocks : []).forEach((b) => {
      if (typeof b !== "object" || b === null) return;
      if ("piece" in b) return void names.add(b.as);
      if ("columns" in b) return b.columns.forEach(walk);
      walk(b.blocks);
    });
  for (const s of Object.values(a.layout?.layout.screens ?? {})) walk(s.blocks);
  if (!names.size) return null;
  const files = a.kit?.app ? await plugins(env, a.kit.plugin).kitFiles() : null;
  const all = [...(files?.parts ? readParts(files.parts).parts : []), ...(appKit()[KIT_PARTS_FILE] ? readParts(appKit()[KIT_PARTS_FILE]).parts : [])];
  const parts: Record<string, TemplateNode[]> = {};
  for (const n of names) {
    const p = all.find((x) => x.name === n && x.for === "items");
    const card = p ? partCard(p.html) : null;
    if (card?.ok) parts[n] = card.nodes;
  }
  return { parts };
}

// What the sign-in pages are arranged by. They are drawn before anyone is
// signed in, so this is public, and holds nothing about other screens.
export function publicScreens(a: Appearance): ScreensDecl | null {
  const own = Object.entries(a.layout?.layout.screens ?? {}).filter(([id]) => Object.hasOwn(SCREENS, id) && SCREENS[id].public);
  return own.length ? Object.fromEntries(own) : null;
}

const SAMPLE_ITEMS = [
  { title: "Campaign sent", text: "Spring menu, to 42 people", when: "Today", tone: "good" as const },
  { title: "Waiting for approval", text: "Summer menu", when: "Yesterday", tone: "wait" as const },
  { title: "Booking form", text: "Two new contacts", when: "Monday" },
];
function nodesHtml(nodes: readonly TemplateNode[]): string {
  return nodes.map((n) => (typeof n === "string" ? esc(n) : `<${n[0]}${n[1].map(([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${["br", "hr", "img"].includes(n[0]) ? "" : `${nodesHtml(n[2])}</${n[0]}>`}`)).join("");
}

// The Components page (GET /api/kit/sample), for a sealed frame: every part
// of the kit in use, in light and dark. Without a kit, or with one that has
// no parts.json, the examples are those of the app's own.
export async function kitSample(env: KernelEnv, a: Appearance): Promise<string> {
  const own = appKit();
  const files = a.kit ? await plugins(env, a.kit.plugin).kitFiles() : null;
  const theirs = files?.parts ? readParts(files.parts).parts : [];
  const base = own[KIT_PARTS_FILE] ? readParts(own[KIT_PARTS_FILE]).parts : [];
  // A kit may restyle only some parts: the rest are the app's own, as on
  // its screens.
  const parts = [...base.map((p) => theirs.find((t) => t.name === p.name) ?? p), ...theirs.filter((t) => !base.some((p) => p.name === t.name))];
  const css = `${own[KIT_FILE] ?? ""}\n${await kitCss(env, a)}`;
  const theme = a.theme?.theme ?? null;
  const vars = (mode: "light" | "dark") => Object.entries({ "--os-tracking-heading": "-0.025em", ...themeVars(theme, mode) }).map(([k, v]) => `${k}: ${v};`).join(" ");
  const href = googleFontsHref(theme);
  const row = (p: KitPart) => {
    const filled = p.for ? partCard(p.html) : null;
    const shown = filled?.ok ? nodesHtml(fillItems(filled.nodes, SAMPLE_ITEMS)) : p.html;
    const html = (mode: string) => `<div class="os-side os-${mode}">${shown}</div>`;
    return `<section class="os-part" id="${esc(p.name)}"><h2>${esc(p.title)} <code>${esc(p.name)}</code></h2>${p.use ? `<p>${esc(p.use)}</p>` : ""}<div class="os-pair">${html("light")}${html("dark")}</div></section>`;
  };
  // The page's own words keep the kernel's look, so a kit can't change them.
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">${href ? `<link rel="stylesheet" href="${esc(href)}">` : ""}<style>
body { margin: 0; background: #fff; color: #222; font: 14px/1.5 system-ui, sans-serif; }
.os-light { ${vars("light")} }
.os-dark { ${vars("dark")} }
.os-part { padding: 14px 16px 18px; border-bottom: 1px solid #ddd; }
.os-part > h2 { margin: 0; font-size: 15px; } .os-part > h2 code { margin-left: 6px; color: #666; font-size: 12px; font-weight: 400; }
.os-part > p { margin: 2px 0 0; color: #666; }
.os-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); gap: 12px; margin-top: 10px; }
.os-side { position: relative; min-width: 0; padding: 16px; overflow: auto; contain: paint; border-radius: 8px; background: var(--os-canvas); color: var(--os-text); font-family: var(--os-font); font-size: calc(var(--os-size-base) * 0.875); border: 1px solid var(--os-border); }
</style><style>${css}</style></head><body>${parts.map(row).join("")}</body></html>`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The install card's sample of a theme (GET /api/theme/sample): its palette
// and a piece of the app, in light and in dark side by side. The kernel
// writes it from the values, which passed the validator.
export function themeSample(theme: ThemeDecl): string {
  const panel = (mode: "light" | "dark") => {
    const v = themeVars(theme, mode);
    const swatches = [...THEME_COLORS, ...OPTIONAL_COLORS].map((c) => `<li><span class="sw" style="background:${esc(v[COLOR_VAR[c]])}"></span>${esc(c)} <code>${esc(v[COLOR_VAR[c]])}</code></li>`).join("");
    const vars = Object.entries(v).map(([k, x]) => `${k}: ${esc(x)};`).join(" ");
    return `<section class="mode" style="${vars}">
<h2>${mode === "light" ? "Light" : "Dark"}</h2>
<ul class="palette">${swatches}</ul>
<div class="card">
<h3>Approvals waiting</h3>
<p>Text on a card. <span class="muted">Muted text.</span> <a href="#x">A link</a></p>
<p><span class="danger">Something failed.</span> <span class="success">Approved.</span> <span class="badge">Waiting</span></p>
<p><span class="button">Approve</span> <span class="button ghost">Ask for changes</span></p>
</div>
</section>`;
  };
  const href = googleFontsHref(theme);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${href ? `<link rel="stylesheet" href="${esc(href)}">` : ""}<style>
body { margin: 0; display: flex; flex-wrap: wrap; gap: 12px; padding: 12px; font-family: system-ui, sans-serif; }
.mode { flex: 1 1 260px; background: var(--os-bg); color: var(--os-text); font-family: var(--os-font); font-size: var(--os-size-base); padding: var(--os-space-md); border-radius: var(--os-radius); border: 1px solid var(--os-border); }
h2 { font-family: var(--os-font-heading); font-size: var(--os-size-lg); margin: 0 0 var(--os-space-sm); }
h3 { font-family: var(--os-font-heading); font-size: var(--os-size-base); margin: 0 0 var(--os-space-xs); }
.palette { list-style: none; padding: 0; margin: 0 0 var(--os-space-md); display: grid; grid-template-columns: 1fr 1fr; gap: 4px 12px; font-size: var(--os-size-sm); }
.sw { display: inline-block; width: 16px; height: 16px; border-radius: 4px; border: 1px solid var(--os-border); vertical-align: -3px; margin-right: 6px; }
code { font-family: var(--os-font-mono); }
.card { background: var(--os-surface); border: 1px solid var(--os-border); border-radius: var(--os-radius); padding: var(--os-space-md); box-shadow: var(--os-shadow-md); }
.card p { margin: var(--os-space-xs) 0; }
.muted { color: var(--os-muted); } a { color: var(--os-accent); } .danger { color: var(--os-danger); } .success { color: var(--os-success); }
.button { display: inline-block; padding: 6px 14px; border-radius: calc(var(--os-radius) * 0.7); background: var(--os-primary); color: var(--os-on-primary); font-weight: 600; }
.button.ghost { background: transparent; color: var(--os-text); border: 1px solid var(--os-border-strong); }
.badge { display: inline-block; padding: 1px 8px; border-radius: var(--os-radius-small, 4px); background: var(--os-warning-soft); color: var(--os-warning); font-size: var(--os-size-xs); font-weight: 600; }
</style></head><body>${panel("light")}${panel("dark")}</body></html>`;
}
