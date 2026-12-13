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

export const THEME_COLORS = ["background", "surface", "text", "muted", "accent", "danger", "success", "border"] as const;
export type ThemeColor = (typeof THEME_COLORS)[number];
export const TYPE_STEPS = ["xs", "sm", "base", "lg", "xl", "xxl"] as const;
export const SPACE_STEPS = ["xs", "sm", "md", "lg", "xl"] as const;
export const SHADOW_LEVELS = ["sm", "md", "lg"] as const;

export type ThemePalette = Record<ThemeColor, string>;
export type ThemeDecl = {
  colors: { light: ThemePalette; dark: ThemePalette };
  fonts?: { body?: string; heading?: string; mono?: string; google?: string[] };
  type?: Partial<Record<(typeof TYPE_STEPS)[number], string>>;
  space?: Partial<Record<(typeof SPACE_STEPS)[number], string>>;
  radius?: string;
  shadows?: Partial<Record<(typeof SHADOW_LEVELS)[number], string>>;
  // The id of a file a person uploaded (GET /api/files/:id, docs/kernel.md section 25): an image.
  logo?: string;
};

// The CSS custom property of each colour. Plugin Views use these names.
export const COLOR_VAR: Record<ThemeColor, string> = {
  background: "--os-bg",
  surface: "--os-surface",
  text: "--os-text",
  muted: "--os-muted",
  accent: "--os-accent",
  danger: "--os-danger",
  success: "--os-success",
  border: "--os-border",
};

// The app's own look (src/styles/shell.css holds the same values; a test
// keeps the two equal).
export const DEFAULT_THEME = {
  colors: {
    light: { background: "#f4f2f7", surface: "#fefdfe", text: "#221a26", muted: "#62586a", accent: "#7a2e6e", danger: "#a3261c", success: "#7a2e6e", border: "#ddd7e3" },
    dark: { background: "#151118", surface: "#1e1922", text: "#eee8f1", muted: "#b0a6b8", accent: "#e29ad6", danger: "#ff9a8f", success: "#e29ad6", border: "#352d3b" },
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
  }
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
    for (const on of ["background", "surface"] as const) {
      for (const c of TEXT_COLORS) {
        const ratio = contrast(p[c], p[on]);
        if (ratio < AA) out.push({ code: "manifest.theme-contrast", path: `/theme/colors/${mode}/${c}`, message: `${c} on ${on} in ${mode} mode has a contrast of ${ratio.toFixed(2)}:1; WCAG AA needs at least ${AA}:1` });
      }
    }
  }
  return out;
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
export function themeVars(t: ThemeDecl | null, mode: "light" | "dark"): Record<string, string> {
  const d = DEFAULT_THEME;
  const p = (t ?? d).colors[mode];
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

// The stylesheet of a theme: both modes, for `selector`. Every value was
// checked above and is written again from its type, never copied as CSS.
export function themeCss(t: ThemeDecl | null, selector = ":root"): string {
  const block = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `${k}: ${v};`).join(" ");
  const href = googleFontsHref(t);
  const lines = [`${selector} { ${block(themeVars(t, "light"))} }`, `@media (prefers-color-scheme: dark) { ${selector} { ${block(themeVars(t, "dark"))} } }`];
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
