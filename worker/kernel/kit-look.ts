// What of a design kit reaches the app's own screens (docs/kernel.md section
// 26): how a part looks, never whether it shows or where it sits. Built from
// allow-lists, like the card sanitizer: a declaration that is not one of
// these is left out, so a kit can't hide a warning, cover a button or set
// text in the colour behind it. Plugins' cards and Views get the whole
// stylesheet; this is only for the app.
//
// - colours: only the theme's. Text takes a text colour and a background a
//   background colour, and the theme's check keeps those readable together.
//   The primary button's pair stays the theme's own.
// - sizes, padding and gaps: a token, or a length within limits, tighter for
//   a small part such as a status, so none can push out what is beside it.
// - selectors: only the kit's own class names, how a part stands (primary,
//   bad) and elements, so a rule can't aim at one of the app's own places.
// - the one mark is a status's dot (.kit-status::before).
// What a colour means (good, wait, bad, the primary button) stays the
// theme's: shell.css sets those itself, outside every layer.
//
// The input passed sanitizeCss. Strings and comments are taken out first, so
// a brace inside one can't end a rule; what is left is rebuilt from checked
// pieces, never copied. Pure. The build
// runs it on the catalog's kit too (scripts/build-shell.ts), so the app's
// own look and that kit are one source.

export const KIT_LAYER = "kit";

const T = (names: string) => `var\\(--os-(?:${names})\\)`;
const TEXT = T("text|muted|accent|danger|success|warning");
const BACK = `(?:transparent|${T("bg|surface|canvas|fill|accent-soft|success-soft|danger-soft|warning-soft")})`;
const ANY = `(?:transparent|currentColor|${T("text|muted|accent|danger|success|warning|border|border-strong|border-field|bg|surface|canvas|fill|accent-soft|success-soft|danger-soft|warning-soft|primary")})`;
const MIX = `color-mix\\(in srgb, ?${BACK} \\d{1,3}%, ?${BACK}\\)`;
const STYLE = "(?:none|solid|dashed|dotted)";
const re = (s: string) => new RegExp(`^(?:${s})$`, "i");

// A selector that ends in an element, not in one of the kit's own parts: it
// takes no colour that means something.
const PLAIN_TEXT = re(T("text|muted|accent"));
const PLAIN_BACK = re(`transparent|${T("bg|surface|canvas|fill|accent-soft")}`);
const COLOR = re(TEXT);
const BACKGROUND = re(`${BACK}|${MIX}`);
const MIXED = re(MIX);
const LINE = re(ANY);

// A length in px (rem and em counted at 16 px) within limits, or a token,
// alone or in one small calc().
function length(v: string, min: number, max: number, tokens: string): boolean {
  if (v === "0") return min <= 0;
  const m = /^(\d*\.?\d+)(px|rem|em)$/.exec(v);
  if (m) {
    const px = Number(m[1]) * (m[2] === "px" ? 1 : 16);
    return px >= min && px <= max;
  }
  if (re(T(tokens)).test(v)) return true;
  const c = new RegExp(`^calc\\(${T(tokens)} ?(?:([*/]) ?(\\d*\\.?\\d+)|([+-]) ?(\\d*\\.?\\d+)px)\\)$`).exec(v);
  if (!c) return false;
  if (c[1] === "*") return Number(c[2]) >= (min > 0 ? 0.8 : 0.4) && Number(c[2]) <= 2;
  if (c[1] === "/") return min === 0 && Number(c[2]) >= 1 && Number(c[2]) <= 2.5;
  return min === 0 && Number(c[4]) <= 12;
}

// Splits a value at its top-level spaces.
function parts(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let word = "";
  for (const ch of v) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === " " && depth === 0) {
      if (word) out.push(word);
      word = "";
    } else word += ch;
  }
  if (word) out.push(word);
  return out;
}
const each = (v: string, max: number, ok: (p: string) => boolean) => {
  const p = parts(v);
  return p.length > 0 && p.length <= max && p.every(ok);
};
// How much room a part may take: its largest text and padding, and the tokens
// that stay within them.
type Limits = { font: number; fonts: string; pad: number; pads: string; element?: true };
const SMALL_FONTS = "size-xs|size-sm|size-base|size-lg";
const TEXT_PART: Limits = { font: 20, fonts: SMALL_FONTS, pad: 48, pads: "space-xs|space-sm|space-md|space-lg|space-xl|cell-pad" };
const TITLE: Limits = { ...TEXT_PART, font: 40, fonts: `${SMALL_FONTS}|size-xl|size-xxl` };
const CONTROL: Limits = { ...TEXT_PART, pad: 28, pads: "space-xs|space-sm|space-md|space-lg|cell-pad" };
const TAG: Limits = { font: 16, fonts: "size-xs|size-sm|size-base", pad: 16, pads: "space-xs|space-sm|cell-pad" };
const ELEMENT: Limits = { font: 16, fonts: "size-xs|size-sm|size-base", pad: 16, pads: "space-xs|space-sm|space-md|cell-pad", element: true };
const LIMITS: Record<string, Limits> = { "kit-title": TITLE, "kit-number": TITLE, "kit-numbers": TITLE, "kit-glance-title": TITLE, "kit-status": TAG, "kit-button": CONTROL, "kit-input": CONTROL, "kit-tab": CONTROL };
const space = (v: string, l: Limits = TEXT_PART) => length(v, 0, l.pad, l.pads);
const line = (v: string) => length(v, 0, 6, "none") || re(STYLE).test(v) || LINE.test(v);
const num = (v: string, min: number, max: number) => /^-?\d*\.?\d+$/.test(v) && Number(v) >= min && Number(v) <= max;

const LOOK: Record<string, (v: string, l: Limits) => boolean> = {
  color: (v, l) => (l.element ? PLAIN_TEXT : COLOR).test(v),
  "background-color": (v, l) => (l.element ? PLAIN_BACK.test(v) || (MIXED.test(v) && !/success|danger|warning/.test(v)) : BACKGROUND.test(v)),
  "font-family": (v) => re(T("font|font-heading|font-mono")).test(v),
  // Not in em: one inside another would multiply, down to nothing.
  "font-size": (v, l) => !/\dem$/.test(v) && length(v, 11, l.font, l.fonts),
  "font-weight": (v) => v === "normal" || v === "bold" || num(v, 300, 900),
  "font-style": (v) => v === "normal" || v === "italic",
  "font-variant-numeric": (v) => v === "normal" || v === "tabular-nums",
  "line-height": (v) => num(v, 1, 2),
  "letter-spacing": (v) => v === "normal" || re(T("tracking-heading|tracking-body")).test(v) || (/^-?\d*\.?\d+em$/.test(v) && num(v.slice(0, -2), -0.05, 0.15)),
  "text-transform": (v) => ["none", "uppercase", "lowercase", "capitalize"].includes(v),
  padding: (v, l) => each(v, 4, (p) => space(p, l)),
  gap: (v, l) => each(v, 2, (p) => space(p, l)),
  "row-gap": space,
  "column-gap": space,
  border: (v) => each(v, 3, line),
  "border-color": (v) => each(v, 4, (p) => LINE.test(p)),
  "border-width": (v) => each(v, 4, (p) => length(p, 0, 6, "none")),
  "border-style": (v) => each(v, 4, (p) => re(STYLE).test(p)),
  "border-radius": (v) => each(v, 4, (p) => p === "50%" || p === "999px" || length(p, 0, 40, "radius|radius-small|radius-field|radius-tag")),
  "box-shadow": (v) => v === "none" || re(T("shadow-sm|shadow-md|shadow-lg")).test(v),
};
for (const s of ["top", "right", "bottom", "left"]) {
  LOOK[`padding-${s}`] = space;
  LOOK[`border-${s}`] = LOOK.border;
}

// The status's dot: small, in the line of the word, in a colour of the theme.
const small = (v: string) => length(v, 0, 12, "none");
const MARK: Record<string, (v: string, l: Limits) => boolean> = {
  content: (v) => v === '""',
  display: (v) => ["none", "inline-block"].includes(v),
  flex: (v) => v === "none",
  width: small,
  height: small,
  "border-radius": LOOK["border-radius"],
  "background-color": (v) => LINE.test(v),
};
const DOT = /^\.kit-status(?:\.(?:good|wait|bad))?::before$/;

type Rule = { selectors: string[]; body: [string, string][] };
const squeeze = (s: string) => s.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
// A selector: the kit's classes, how a part stands, elements, and the states
// of a control. No other class, id, attribute or function.
const STANDS = "primary|danger|small|big|good|wait|bad|active";
const PART = `\\.kit-[a-z][a-z0-9-]{0,39}(?:\\.(?:kit-[a-z][a-z0-9-]{0,39}|${STANDS}))*`;
const STATE = "(?::(?:hover|active|focus-visible|first-child|last-child))";
const COMPOUND = `(?:[a-z][a-z0-9]{0,9}(?:${PART})?|${PART})${STATE}*`;
const SELECTOR = new RegExp(`^${PART}${STATE}*(?: ?[>+~ ] ?${COMPOUND})*$`);
const MEDIA = /^@media [a-z0-9 ():,.<>=-]{1,120}$/i;
// The part a selector is about: its last piece. An element there may be
// anything the app put in, so it gets the tightest limits.
const limitsOf = (sel: string): Limits => {
  const last = sel.split(/[\s>+~]+/).at(-1) ?? "";
  const found = last.match(/\.kit-[a-z][a-z0-9-]*/g);
  if (!found) {
    // A heading, and a figure among figures, may be larger.
    if (/^\.kit-numbers (?:dd|b)$/.test(sel)) return { ...ELEMENT, font: TITLE.font, fonts: TITLE.fonts };
    return /^h[1-4]$/.test(last) ? { ...ELEMENT, font: TEXT_PART.font, fonts: SMALL_FONTS } : ELEMENT;
  }
  return tightest(found.map((c) => LIMITS[c.slice(1)] ?? TEXT_PART));
};
const tightest = (list: Limits[]): Limits => {
  const l = list.reduce((a, b) => (b.pad < a.pad || (b.pad === a.pad && b.font < a.font) ? b : a));
  return list.some((x) => x.element) ? { ...l, element: true } : l;
};

function rules(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    const prelude = squeeze(css.slice(i, open));
    let depth = 1;
    let j = open + 1;
    for (; j < css.length && depth > 0; j++) depth += css[j] === "{" ? 1 : css[j] === "}" ? -1 : 0;
    const body = css.slice(open + 1, j - 1);
    i = j;
    if (prelude.startsWith("@")) {
      // Only a rule for a width or for less motion; one that tests what the
      // browser can do is a plugin's matter.
      const inner = MEDIA.test(prelude) ? rules(body) : "";
      if (inner) out += `${prelude} {\n${inner}}\n`;
      continue;
    }
    const r = rule(prelude, body);
    if (r) out += `${r.selectors.join(", ")} { ${r.body.map(([p, v]) => `${p}: ${v};`).join(" ")} }\n`;
  }
  return out;
}

function rule(prelude: string, body: string): Rule | null {
  const list = splitTop(prelude);
  const dot = list.every((s) => DOT.test(s));
  if (!dot && !list.every((s) => SELECTOR.test(s))) return null;
  const allow = dot ? MARK : LOOK;
  // A rule for several parts keeps to the tightest of them.
  const limits = tightest(list.map(limitsOf));
  const kept: [string, string][] = [];
  for (const d of body.split(";")) {
    const at = d.indexOf(":");
    if (at < 0) continue;
    let prop = d.slice(0, at).trim().toLowerCase();
    const value = squeeze(d.slice(at + 1));
    if (prop === "background") prop = "background-color";
    if (Object.hasOwn(allow, prop) && allow[prop](value, limits)) kept.push([prop, value]);
  }
  return kept.length ? { selectors: list, body: kept } : null;
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) {
      out.push(s.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(s.slice(from).trim());
  return out;
}

export function appLook(css: string): string {
  return rules(css.replace(/\/\*[\s\S]*?\*\/|"[^"\n]*"|'[^'\n]*'/g, (m) => (m[0] === "/" ? " " : m.length === 2 ? '""' : '"-"')));
}
