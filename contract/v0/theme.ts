// Themes, layout and menu areas (issue #259, docs/contract.md section 3).
//
// A theme is design values only: colours for light and dark, font
// families, a type scale, a spacing scale, a corner radius, shadow levels
// and a logo. Every value has a type the checks below hold it to (a colour
// is an opaque hex colour, a length a px or rem length within bounds), so a
// theme can change how the app looks but cannot hide or move anything. The
// app applies the active theme as `--os-*` CSS custom properties, in its own
// pages and in every plugin View frame. One table drives the validator, the
// kernel's stylesheet, the frames and the app's defaults.
//
// Pure: the validator, the kernel and the app all load it.
import type { ScreensDecl } from "./screens.ts";

export const THEME_COLORS = ["background", "surface", "text", "muted", "accent", "danger", "success", "border"] as const;
export type ThemeColor = (typeof THEME_COLORS)[number];
export const TYPE_STEPS = ["xs", "sm", "base", "lg", "xl", "xxl"] as const;
export const SPACE_STEPS = ["xs", "sm", "md", "lg", "xl"] as const;
export const SHADOW_LEVELS = ["sm", "md", "lg"] as const;

// Issue #277, optional in each mode: the waiting colour (checked for AA like
// the text colours), the content panel's colour and the stronger border of
// inputs and buttons.
export const OPTIONAL_COLORS = ["warning", "canvas", "borderStrong"] as const;
export type OptionalColor = (typeof OPTIONAL_COLORS)[number];
export const THEME_MODES = ["system", "light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];
export const PRIMARY_BUTTONS = ["accent", "ink"] as const;
export const DENSITIES = ["comfortable", "compact"] as const;
export const NUMBER_STYLES = ["proportional", "tabular"] as const;
// Letter-spacing, in em.
export const TRACKING_BOUND = 0.05;

export type ThemePalette = Record<ThemeColor, string> & Partial<Record<OptionalColor, string>>;
export type ThemeDecl = {
  // The appearance a person sees until they choose one in Settings, Appearance.
  mode?: ThemeMode;
  colors: { light: ThemePalette; dark: ThemePalette };
  fonts?: { body?: string; heading?: string; mono?: string; google?: string[] };
  type?: Partial<Record<(typeof TYPE_STEPS)[number], string>>;
  space?: Partial<Record<(typeof SPACE_STEPS)[number], string>>;
  radius?: string;
  // Badges and inputs.
  radiusSmall?: string;
  shadows?: Partial<Record<(typeof SHADOW_LEVELS)[number], string>>;
  // `ink`: primary buttons filled with the text colour, labelled in the background colour.
  buttons?: { primary?: (typeof PRIMARY_BUTTONS)[number] };
  density?: (typeof DENSITIES)[number];
  tracking?: { heading?: string; body?: string };
  numbers?: (typeof NUMBER_STYLES)[number];
  // The id of a file a person uploaded (GET /api/files/:id, docs/kernel.md section 25): an image.
  logo?: string;
};

// The CSS custom property of each colour. Plugin Views use these names.
export const COLOR_VAR: Record<ThemeColor | OptionalColor, string> = {
  background: "--os-bg",
  surface: "--os-surface",
  text: "--os-text",
  muted: "--os-muted",
  accent: "--os-accent",
  danger: "--os-danger",
  success: "--os-success",
  border: "--os-border",
  warning: "--os-warning",
  canvas: "--os-canvas",
  borderStrong: "--os-border-strong",
};

// Heights and table padding of each density (issue #277): menu rows,
// buttons, inputs and a table cell's padding top and bottom.
export const DENSITY_VARS = {
  comfortable: { "--os-row-menu": "44px", "--os-row-button": "44px", "--os-row-input": "40px", "--os-cell-pad": "10px" },
  compact: { "--os-row-menu": "32px", "--os-row-button": "34px", "--os-row-input": "38px", "--os-cell-pad": "6px" },
} as const;

// The app's own look (src/styles/shell.css holds the same values; a test
// keeps the two equal).
export const DEFAULT_THEME = {
  colors: {
    light: { background: "#f4f2f7", surface: "#fefdfe", text: "#221a26", muted: "#62586a", accent: "#7a2e6e", danger: "#a3261c", success: "#7a2e6e", border: "#ddd7e3", warning: "#7a4a00", borderStrong: "#8a7f93" },
    dark: { background: "#151118", surface: "#1e1922", text: "#eee8f1", muted: "#b0a6b8", accent: "#e29ad6", danger: "#ff9a8f", success: "#e29ad6", border: "#352d3b", warning: "#edbb5a", borderStrong: "#7f7489" },
  },
  fonts: {
    body: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    heading: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    mono: 'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace',
  },
  type: { xs: "0.8rem", sm: "0.87rem", base: "1rem", lg: "1.07rem", xl: "1.3rem", xxl: "1.7rem" },
  space: { xs: "4px", sm: "10px", md: "20px", lg: "24px", xl: "40px" },
  radius: "14px",
  shadows: { sm: "0 1px 2px #2814320f", md: "0 1px 2px #2814320f, 0 6px 18px #2814320d", lg: "0 2px 4px #28143214, 0 12px 32px #28143214" },
} as const;

// Lengths: px or rem, bounded per use, so a type size cannot shrink text
// out of sight and a radius or spacing cannot push things off screen.
const LENGTH = /^(\d{1,3}(?:\.\d{1,3})?)(px|rem)$/;
const toPx = (v: string): number | null => {
  const m = LENGTH.exec(v);
  return m ? Number(m[1]) * (m[2] === "rem" ? 16 : 1) : null;
};
export const BOUNDS = { type: [10, 64], space: [0, 48], radius: [0, 32] } as const;
const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
// A font stack: family names, quoted or bare, separated by commas.
const FONT_FAMILY = /^(?:"[A-Za-z0-9 -]{1,60}"|'[A-Za-z0-9 -]{1,60}'|-?[A-Za-z][A-Za-z0-9 -]{0,59})$/;
const GOOGLE_FAMILY = /^[A-Z][A-Za-z0-9 ]{0,59}$/;
// A shadow: up to three layers of "x y blur [spread] #colour", px only,
// the colour with an optional alpha.
const SHADOW_LAYER = /^(-?\d{1,2}(?:px)?)( -?\d{1,2}(?:px)?){1,3} #(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const fontStackProblem = (stack: string): string | null => {
  const parts = stack.split(",").map((p) => p.trim());
  if (stack.length > 200 || parts.length > 12 || parts.some((p) => !FONT_FAMILY.test(p))) return "a font stack is up to 12 family names separated by commas (letters, digits, spaces and hyphens; quote names with spaces)";
  const unreadable = parts.find((p) => UNREADABLE_FONT.test(p.replace(/^["']|["']$/g, "")));
  if (unreadable) return `${unreadable} shows symbols or blanks instead of letters`;
  return null;
};

// Fonts that draw symbols, bars or blocks in place of letters: text set in
// them cannot be read, so a theme may not name them (issue #259 review).
export const UNREADABLE_FONT = /^(?:wingdings|webdings|symbol\b|flow\b|redacted|libre barcode)/i;

// WCAG 2 contrast.
const rgb = (hex: string): [number, number, number] => {
  const h = hex.slice(1);
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
};
const luminance = (hex: string): number => {
  const [r, g, b] = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
// WCAG AA for normal text.
export const AA = 4.5;
// The colours the app sets text in, each checked on the background and on
// a surface (cards), in both modes.
export const TEXT_COLORS: readonly ThemeColor[] = ["text", "muted", "accent", "danger", "success"];

export type ThemeProblem = { code: "manifest.theme" | "manifest.theme-contrast"; path: string; message: string };

// Every problem with a theme that passed the manifest schema (its shape):
// bounds, font names and contrast. Empty when it may be used.
export function themeProblems(t: ThemeDecl): ThemeProblem[] {
  const out: ThemeProblem[] = [];
  const bad = (path: string, message: string) => out.push({ code: "manifest.theme", path: `/theme${path}`, message });
  for (const mode of ["light", "dark"] as const) {
    for (const c of THEME_COLORS) if (!COLOR.test(t.colors[mode][c] ?? "")) bad(`/colors/${mode}/${c}`, "a colour is an opaque hex colour, #rgb or #rrggbb");
    for (const c of OPTIONAL_COLORS) {
      const v = t.colors[mode][c];
      if (v !== undefined && !COLOR.test(v)) bad(`/colors/${mode}/${c}`, "a colour is an opaque hex colour, #rgb or #rrggbb");
    }
  }
  const oneOf = (path: string, v: unknown, values: readonly string[]) => {
    if (v !== undefined && !values.includes(v as string)) bad(path, `one of ${values.map((x) => `"${x}"`).join(", ")}`);
  };
  oneOf("/mode", t.mode, THEME_MODES);
  oneOf("/buttons/primary", t.buttons?.primary, PRIMARY_BUTTONS);
  oneOf("/density", t.density, DENSITIES);
  oneOf("/numbers", t.numbers, NUMBER_STYLES);
  for (const [k, v] of Object.entries(t.tracking ?? {})) if (trackingEm(v) === null) bad(`/tracking/${k}`, `letter-spacing in em, from -${TRACKING_BOUND}em to ${TRACKING_BOUND}em`);
  for (const [k, v] of Object.entries(t.fonts ?? {})) {
    if (k === "google") {
      for (const [i, f] of (v as string[]).entries()) {
        if (!GOOGLE_FAMILY.test(f)) bad(`/fonts/google/${i}`, "a Google Fonts family name, such as Inter or Playfair Display");
        else if (UNREADABLE_FONT.test(f)) bad(`/fonts/google/${i}`, `${f} shows symbols or blanks instead of letters`);
      }
    } else {
      const p = fontStackProblem(v as string);
      if (p) bad(`/fonts/${k}`, p);
    }
  }
  const length = (path: string, v: string, [min, max]: readonly [number, number]) => {
    const px = toPx(v);
    if (px === null || px < min || px > max) bad(path, `a length in px or rem from ${min}px to ${max}px`);
  };
  for (const [k, v] of Object.entries(t.type ?? {})) length(`/type/${k}`, v, BOUNDS.type);
  for (const [k, v] of Object.entries(t.space ?? {})) length(`/space/${k}`, v, BOUNDS.space);
  if (t.radius !== undefined) length("/radius", t.radius, BOUNDS.radius);
  if (t.radiusSmall !== undefined) length("/radiusSmall", t.radiusSmall, BOUNDS.radius);
  for (const [k, v] of Object.entries(t.shadows ?? {})) {
    const layers = v.split(",").map((l) => l.trim());
    if (layers.length > 3 || layers.some((l) => !SHADOW_LAYER.test(l))) bad(`/shadows/${k}`, 'a shadow is up to 3 layers of "x y blur [spread] #colour", in px');
  }
  if (t.logo !== undefined && !UUID.test(t.logo)) bad("/logo", "the logo is the id of an uploaded image");
  if (out.length) return out;
  for (const mode of ["light", "dark"] as const) {
    const p = t.colors[mode];
    // Light is dark text on a light page and dark the reverse: the browser's
    // own controls and scrollbars follow the mode, not the theme.
    const lighter = luminance(p.background) > luminance(p.text);
    if (lighter !== (mode === "light")) out.push({ code: "manifest.theme-contrast", path: `/theme/colors/${mode}/background`, message: mode === "light" ? "in light mode the background must be lighter than the text" : "in dark mode the background must be darker than the text" });
    // Page text sits on the canvas too, when a theme sets one (issue #277),
    // and the waiting colour is text on each of them.
    const grounds = ["background", "surface", ...(p.canvas !== undefined ? (["canvas"] as const) : [])] as const;
    const colors = [...TEXT_COLORS, ...(p.warning !== undefined ? (["warning"] as const) : [])];
    for (const on of grounds) {
      for (const c of colors) {
        const ratio = contrast(p[c]!, p[on]!);
        if (ratio < AA) out.push({ code: "manifest.theme-contrast", path: `/theme/colors/${mode}/${c}`, message: `${c} on ${on} in ${mode} mode has a contrast of ${ratio.toFixed(2)}:1; WCAG AA needs at least ${AA}:1` });
      }
    }
    // An ink button is the text colour with the background colour on it.
    // The text on background is checked above; on hover the fill moves
    // INK_HOVER of the way toward the background (shell.css), which is the
    // pair with the least contrast, so that is the one checked here.
    if (t.buttons?.primary === "ink") {
      const ratio = contrast(p.background, inkHover(p.text, p.background));
      if (ratio < AA) out.push({ code: "manifest.theme-contrast", path: "/theme/buttons/primary", message: `an ink button's label (background on the hovered text colour) in ${mode} mode has a contrast of ${ratio.toFixed(2)}:1; WCAG AA needs at least ${AA}:1` });
    }
  }
  return out;
}

// A tracking value ("-0.02em") as a number of em within the bound, or null.
const TRACKING = /^(-?)(\d(?:\.\d{1,3})?)em$/;
export function trackingEm(v: unknown): number | null {
  const m = typeof v === "string" ? TRACKING.exec(v) : null;
  if (!m) return null;
  const n = Number(m[2]) * (m[1] ? -1 : 1);
  return Math.abs(n) <= TRACKING_BOUND ? n : null;
}

// How far a primary button's fill moves toward --primary-mix on hover
// (shell.css `button.primary:hover`, color-mix 86%): for an ink button,
// toward the background.
export const INK_HOVER = 0.14;
export function inkHover(text: string, background: string): string {
  return mix(text, background, 1 - INK_HOVER);
}

// Mixes two colours, `w` of the first: for the tints the app derives.
export function mix(a: string, b: string, w: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return `#${x.map((v, i) => Math.round(v * w + y[i] * (1 - w)).toString(16).padStart(2, "0")).join("")}`;
}
// `color` mixed into `base` at `w` or less: the strongest mix on which every
// colour of `texts` reaches AA (the base itself when none does).
export function softTint(color: string, base: string, w: number, texts: readonly string[]): string {
  for (let x = w; x > 0; x -= 0.02) {
    const tint = mix(color, base, x);
    if (texts.every((t) => contrast(t, tint) >= AA)) return tint;
  }
  return full(base);
}
const full = (hex: string) => `#${rgb(hex).map((v) => v.toString(16).padStart(2, "0")).join("")}`;

// The custom properties of one mode, the derived ones included: text on the
// accent (black or white, whichever reads better) and the soft tints.
export const OWN_TINTS = {
  light: { "--os-fill": "#eae5ef", "--os-accent-soft": "#f3e3f0", "--os-success-soft": "#f3e3f0", "--os-danger-soft": "#fbe9e6", "--os-warning": "#7a4a00", "--os-warning-soft": "#faefd6" },
  dark: { "--os-fill": "#2a232f", "--os-accent-soft": "#3a1f36", "--os-success-soft": "#3a1f36", "--os-danger-soft": "#3a1d1a", "--os-warning": "#edbb5a", "--os-warning-soft": "#33290f" },
} as const;
export function themeVars(t: ThemeDecl | null, mode: "light" | "dark"): Record<string, string> {
  const d = DEFAULT_THEME;
  const p: ThemePalette = (t ?? d).colors[mode];
  const vars: Record<string, string> = {};
  for (const c of THEME_COLORS) vars[COLOR_VAR[c]] = full(p[c]);
  vars["--os-on-accent"] = contrast(p.accent, "#ffffff") >= contrast(p.accent, "#000000") ? "#ffffff" : "#000000";
  // Each tint is the colour mixed into the surface, then made fainter until
  // the text set on it (the body text and the colour itself) reaches AA. At
  // no mix it is the surface, where the theme's check already holds.
  vars["--os-accent-soft"] = softTint(p.accent, p.surface, mode === "light" ? 0.14 : 0.22, [p.text, p.accent]);
  vars["--os-fill"] = softTint(p.border, p.background, 0.5, [p.text, p.muted]);
  vars["--os-danger-soft"] = softTint(p.danger, p.surface, 0.12, [p.text, p.danger]);
  vars["--os-success-soft"] = softTint(p.success, p.surface, 0.14, [p.text, p.success]);
  // Issue #277. A theme without a waiting colour keeps what the app showed
  // before it had one: text on a soft amber; without a strong border, the
  // muted colour; without a canvas, the surface.
  const warning = p.warning ?? p.text;
  vars["--os-warning"] = full(warning);
  vars["--os-warning-soft"] = softTint(p.warning ?? "#d99a00", p.surface, 0.18, [p.text, warning]);
  vars["--os-canvas"] = full(p.canvas ?? p.surface);
  vars["--os-border-strong"] = full(p.borderStrong ?? p.muted);
  const ink = t?.buttons?.primary === "ink";
  vars["--os-primary"] = ink ? vars["--os-text"] : vars["--os-accent"];
  vars["--os-on-primary"] = ink ? vars["--os-bg"] : vars["--os-on-accent"];
  Object.assign(vars, DENSITY_VARS[t?.density ?? "comfortable"]);
  // Only when the theme sets them: the app's own rules keep their own
  // values otherwise (a plugin View writes var(--os-tracking-body, normal)).
  for (const k of ["heading", "body"] as const) {
    const em = trackingEm(t?.tracking?.[k]);
    if (em !== null) vars[`--os-tracking-${k}`] = `${em}em`;
  }
  if (t?.numbers) vars["--os-numbers"] = t.numbers === "tabular" ? "tabular-nums" : "normal";
  if (t?.radiusSmall) vars["--os-radius-small"] = t.radiusSmall;
  // What a design kit needs always set: the corners of a button or an input
  // and of a tag (a status), and the border of an input or a button.
  vars["--os-radius-field"] = t?.radiusSmall ?? "calc(var(--os-radius) * 0.65)";
  vars["--os-radius-tag"] = t?.radiusSmall ?? "calc(var(--os-radius) * 0.43)";
  vars["--os-border-field"] = t?.colors[mode].borderStrong ? vars["--os-border-strong"] : vars["--os-border"];
  // Without a theme, the tints are the app's own (shell.css), so what a
  // plugin draws and the Components page match the app's screens.
  if (!t) Object.assign(vars, OWN_TINTS[mode]);
  const fonts = { ...d.fonts, ...(t?.fonts ?? {}) };
  vars["--os-font"] = fonts.body;
  vars["--os-font-heading"] = t?.fonts?.heading ?? t?.fonts?.body ?? d.fonts.heading;
  vars["--os-font-mono"] = fonts.mono;
  for (const s of TYPE_STEPS) vars[`--os-size-${s}`] = t?.type?.[s] ?? d.type[s];
  for (const s of SPACE_STEPS) vars[`--os-space-${s}`] = t?.space?.[s] ?? d.space[s];
  vars["--os-radius"] = t?.radius ?? d.radius;
  for (const s of SHADOW_LEVELS) vars[`--os-shadow-${s}`] = t?.shadows?.[s] ?? d.shadows[s];
  return vars;
}

// The Google Fonts stylesheet a theme asks for, or null.
export function googleFontsHref(t: ThemeDecl | null): string | null {
  const families = t?.fonts?.google ?? [];
  if (!families.length) return null;
  return `https://fonts.googleapis.com/css2?${families.map((f) => `family=${f.replace(/ /g, "+")}:wght@400`).join("&")}&display=swap`;
}

// The person's own choice in Settings, Appearance (issue #277), remembered
// per browser and put on the page's root element as `data-mode`: "light",
// "dark" or "system" (follow the device). Without it the theme's `mode`
// holds, and without that the device's setting.
export const MODE_ATTR = "data-mode";

// The stylesheet of a theme: both modes, for `selector`, with dark where the
// person's choice, the theme's mode or the device asks for it. Every value
// was checked above and is written again from its type, never copied as
// CSS. `extra` adds names of the app's own for each mode.
export function themeCss(t: ThemeDecl | null, selector = ":root", extra?: (mode: "light" | "dark") => Record<string, string>): string {
  const block = (mode: "light" | "dark") => Object.entries({ ...themeVars(t, mode), ...(extra?.(mode) ?? {}) }).map(([k, v]) => `${k}: ${v};`).join(" ");
  const href = googleFontsHref(t);
  const s = selector;
  const dark = block("dark");
  const unset = `${s}:not([${MODE_ATTR}])`;
  const mode = t?.mode ?? "system";
  // Always dark: the person chose dark, or the theme is dark by default and
  // the person chose nothing.
  const always = [`${s}[${MODE_ATTR}="dark"]`, ...(mode === "dark" ? [unset] : [])];
  // Dark when the device is: the person chose to follow it, or the theme does.
  const device = [`${s}[${MODE_ATTR}="system"]`, ...(mode === "system" ? [unset] : [])];
  const lines = [`${s} { ${block("light")} }`, `${always.join(", ")} { ${dark} }`, `@media (prefers-color-scheme: dark) { ${device.join(", ")} { ${dark} } }`];
  if (href) lines.unshift(`@import url("${href}");`);
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- layout and areas

// The icons a menu section may use: the app's own files, by name.
export const AREA_ICONS = ["mega", "tag", "target", "bars", "search", "pen", "gear", "layers", "flow", "case"] as const;
export type AreaIcon = (typeof AREA_ICONS)[number];

// The top-level areas the app suggests, each with its icon. A plugin picks
// one for a kind or page (menu.section) before naming its own; a name not
// on the list becomes its own area with the generic icon.
export const MENU_AREAS: readonly { name: string; icon: AreaIcon }[] = [
  { name: "Marketing", icon: "mega" },
  { name: "Sales", icon: "tag" },
  { name: "Ads", icon: "target" },
  { name: "Analytics", icon: "bars" },
  { name: "SEO", icon: "search" },
  { name: "Content", icon: "pen" },
  { name: "Operations", icon: "gear" },
];
export const DEFAULT_AREA_ICON: AreaIcon = "layers";

// How a kind's list is shown.
export const LIST_VIEWS = ["table", "board", "cards"] as const;
export type ListView = (typeof LIST_VIEWS)[number];

// A plugin's layout (docs/contract.md section 3): the order and icons of
// the menu's plugin sections, the Home cards in order ("<plugin>.<card id>"),
// and how kinds' lists are shown. The app's own sections keep their places.
export type LayoutDecl = {
  sections?: { name: string; icon?: AreaIcon }[];
  home?: string[];
  lists?: { kind: string; view: ListView }[];
  // How the app's own screens are arranged (screens.ts).
  screens?: ScreensDecl;
};

// The icon of an area: the layout's, else the suggested area's, else the
// generic one.
export function areaIcon(name: string, layout?: LayoutDecl | null): AreaIcon {
  const key = name.toLowerCase();
  return layout?.sections?.find((s) => s.name.toLowerCase() === key)?.icon ?? MENU_AREAS.find((a) => a.name.toLowerCase() === key)?.icon ?? DEFAULT_AREA_ICON;
}

// ---------------------------------------------------------------- fixed styles

// How many fixed colours and fonts a plugin's View HTML holds, so the
// install card can say its screens may not follow the theme. The HTML is
// only known when the View runs, so this scans worker.ts's text: hex
// colours, rgb() and hsl() colours, and font-family declarations that do not
// use var(). It also counts email HTML (emails need fixed values), so it is
// a warning, never a refusal. Only counted when ui.json has a View.
export function fixedStyles(worker: string): { colors: number; fonts: number } {
  const colors = (worker.match(/(?<=[:\s,(])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])|\b(?:rgba?|hsla?)\(/g) ?? []).length;
  const fonts = (worker.match(/font(?:-family)?\s*:\s*(?!\s*var\()/g) ?? []).length;
  return { colors, fonts };
}

// How a kind's list is shown: the active layout's choice, else the kind's
// own, else a table. A board needs the kind's status field; without one the
// list stays a table.
type KindListView = { name: string; list?: { columns: readonly string[]; status?: string; actions: readonly unknown[]; view?: ListView } };
export function kindWithLayout<K extends KindListView>(k: K, layout: LayoutDecl | null): K {
  const chosen = layout?.lists?.find((l) => l.kind === k.name)?.view ?? k.list?.view ?? "table";
  const view: ListView = chosen === "board" && !k.list?.status ? "table" : chosen;
  if (view === (k.list?.view ?? "table")) return k;
  return { ...k, list: { ...(k.list ?? { columns: [], actions: [] }), view } };
}
