// The app's screens as pieces (contract/v0/screens.ts). A view builds its
// screen with `screen`: the pieces by name, drawn in the app's own order. An
// active layout may arrange them; `arrange` does that for the whole page,
// once, before it is shown (routes.ts), so no view knows about layouts.
import { SCREENS, type Arrangement, type Block, type PieceItem, type ScreensDecl } from "../../contract/v0/screens.ts";
import type { CardNode } from "./client.ts";
import { cardAttrAllowed } from "./card-host.ts";
import { findAll, h, hOn, type Attrs, type Child, type VElement, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type Pieces = Record<string, Child>;
// What the active layout and kit give: the arrangements, and the kit's
// components a layout draws a piece with.
export type Look = { readonly screens?: ScreensDecl; readonly parts?: Readonly<Record<string, readonly CardNode[]>>; readonly folds?: Map<string, boolean> };

// A screen: `pieces` in the app's own order. A name starting with "_" is a
// message (what a save said, a problem): it is always shown, first. `build`
// says how the app itself lays the pieces out, when not one after another.
export function screen(id: keyof typeof SCREENS & string, attrs: Attrs, pieces: Pieces, o: { build?: (p: Pieces) => Child; tag?: string } = {}): VElement {
  const known = SCREENS[id].pieces;
  for (const name of Object.keys(pieces)) if (!name.startsWith("_") && !Object.hasOwn(known, name)) throw new Error(`shell: ${name} is not a piece of the screen ${id}`);
  return { ...h(o.tag ?? "section", attrs, o.build ? o.build(pieces) : Object.values(pieces)), screen: { id, pieces } };
}

// One line of a list, as a component of the kit may draw it. `href`: what it
// opens; `id`: of its element, so that what changes can be put in its place;
// `actions`: the app's own buttons for it, and what they say.
export type Line = { title: Child; text?: Child; when?: Child; tone?: PieceItem["tone"]; href?: string | null; id?: string; picture?: Child; actions?: Child };

// Marks the list in a piece: the app's own drawing of it, and its lines. A
// component takes the place of this element alone, so the heading, the count
// and "Show more" around it stay.
export function lines(screenId: keyof typeof SCREENS & string, piece: string, items: readonly Line[], node: VElement): VElement {
  if (!SCREENS[screenId].pieces[piece]?.items) throw new Error(`shell: ${piece} of ${screenId} is not a list`);
  return items.length ? { ...node, lines: { screen: screenId, piece, items } } : node;
}

export function arrange(node: VNode, look: Look | null): VNode {
  if (node.kind !== "el") return node;
  if (node.lines && look?.parts) {
    const { screen: id, piece, items } = node.lines;
    const as = asOf(look.screens && Object.hasOwn(look.screens, id) ? look.screens[id].blocks : [], piece);
    if (as && Object.hasOwn(look.parts, as)) return h("div", { class: "piece-lines", id: node.attrs.id }, drawLines(look.parts[as], items));
  }
  const s = node.screen;
  const a = s && look?.screens && Object.hasOwn(look.screens, s.id) ? look.screens[s.id] : undefined;
  const { screen: _pieces, ...own } = node;
  const at: VElement = s && a ? arranged(node, a, look!) : own;
  return { ...at, children: at.children.map((c) => arrange(c, look)) };
}

// The component a layout names for a piece.
function asOf(blocks: readonly Block[], piece: string): string | undefined {
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== "object") continue;
    const as = "piece" in b ? (b.piece === piece ? b.as : undefined) : "columns" in b ? b.columns.map((c: Block[]) => asOf(c, piece)).find(Boolean) : asOf(b.blocks, piece);
    if (as) return as;
  }
  return undefined;
}

// A component's template (parts.json, which the kernel checked as it checks a
// card) with the lines in it, as elements of the page. The line's link is on
// the template's `a` that has no address of its own, else on {{title}}; its
// picture goes in the class `picture`, and its buttons in the class `actions`,
// else at the end of the line.
const SLOT = /\{\{(title|text|when|tone)\}\}/;
function drawLines(template: readonly CardNode[], items: readonly Line[]): readonly VNode[] {
  const has = (nodes: readonly CardNode[], is: (tag: string, cls: string[], attrs: readonly (readonly [string, string])[]) => boolean): boolean =>
    nodes.some((n) => typeof n !== "string" && (is(n[0], classes(n[1]), n[1]) || has(n[2], is)));
  const ownLink = has(template, (tag, _c, attrs) => tag === "a" && !attrs.some(([k]) => k === "href"));
  const ownActions = has(template, (_t, cls) => cls.includes("actions"));
  const words = (s: string, it: Line | null): Child[] =>
    s.split(SLOT).map((x, i) => {
      if (i % 2 === 0) return x;
      if (!it || x === "tone") return null;
      return x === "title" && it.href && !ownLink ? h("a", { href: it.href }, it.title) : it[x as "title" | "text" | "when"];
    });
  const one = (n: CardNode, it: Line | null): Child[] => {
    if (typeof n === "string") return words(n, it);
    const [tag, attrs, children] = n;
    const cls = classes(attrs);
    if (cls.includes("each") && !it) return items.flatMap((x) => draw(n, x));
    const inside = [...children.flatMap((c) => one(c, it)), it && cls.includes("picture") ? it.picture : null, it && cls.includes("actions") ? it.actions : null];
    const out: Attrs = {};
    for (const [k, v] of attrs) if (k !== "id" && cardAttrAllowed(tag, k, v)) out[k] = k === "class" ? v.replace(/\{\{tone\}\}/g, it?.tone ?? "").replace(/\{\{\w+\}\}/g, "").trim() : v.replace(/\{\{\w+\}\}/g, "");
    if (tag === "a" && out.href === undefined && it?.href) out.href = it.href;
    return [element(tag, out, inside)];
  };
  const draw = (n: readonly [string, readonly (readonly [string, string])[], readonly CardNode[]], it: Line): Child[] => {
    const [made] = one(n, it) as VElement[];
    const el = it.id ? { ...made, attrs: { ...made.attrs, id: it.id } } : made;
    const actions = ownActions ? [] : h("div", { class: "line-actions" }, it.actions).children;
    if (!actions.length) return [el];
    const box = h("div", { class: "line-actions" }, actions);
    // A button can't stand in a link.
    if (el.tag === "a") return [el, box];
    return [{ ...el, children: [...el.children, box] }];
  };
  return h("div", {}, template.flatMap((n) => one(n, null))).children;
}
const classes = (attrs: readonly (readonly [string, string])[]) => (attrs.find(([k]) => k === "class")?.[1] ?? "").split(/\s+/);
// A template may use a few elements the app's own views do not.
const element = (tag: string, attrs: Attrs, children: Child[]): VElement => ({ ...h("div", {}, children), tag, attrs: attrs as Record<string, string> });

function arranged(node: VElement, a: Arrangement, look: Look): VElement {
  const { id, pieces } = node.screen!;
  const known = SCREENS[id].pieces;
  const placed = new Set<string>();
  const piece = (name: string): VNode | null => {
    if (!Object.hasOwn(known, name) || placed.has(name)) return null;
    placed.add(name);
    const box = h("div", { class: `piece piece-${name}` }, pieces[name]);
    return box.children.length ? box : null;
  };
  const block = (b: Block, key: string): VNode | null => {
    const name = typeof b === "string" ? b : b && typeof b === "object" && "piece" in b ? b.piece : null;
    if (name !== null) return piece(name);
    if (!b || typeof b !== "object") return null;
    if ("columns" in b && Array.isArray(b.columns)) return h("div", { class: `columns columns-${b.columns.length}${b.wide !== undefined ? ` wide-${b.wide}` : ""}` }, b.columns.map((c, i) => h("div", { class: "column" }, c.map((x, j) => block(x, `${key}/${i}/${j}`)))));
    if (!("blocks" in b) || !Array.isArray(b.blocks)) return null;
    const inside = b.blocks.map((x, i) => block(x, `${key}/${i}`)).filter((x) => x !== null);
    if (!inside.length) return null;
    const words = (s: string) => reveal(s, { newlines: false });
    if ("fold" in b)
      // Open while something in it waits for the person, or as they left it.
      return hOn("details", { class: "fold", id: `fold-${id}-${key.replace(/\W+/g, "-")}`, open: waits(inside) || look.folds?.get(`${id}${key}`) === true }, { toggle: (o) => void look.folds?.set(`${id}${key}`, o) }, h("summary", {}, words(b.fold)), inside);
    return h("div", { class: "card" }, b.card ? h("h2", {}, words(b.card)) : null, inside);
  };
  const first = a.blocks[0] === "title" ? piece("title") : null;
  const blocks = a.blocks.map((b, i) => block(b, `/${i}`));
  // A piece the layout does not know (a later release added it) stands at
  // the end, and so does one it forgot. `hide` leaves one out.
  const rest = Object.keys(pieces).filter((n) => !n.startsWith("_") && !placed.has(n) && !a.hide?.includes(n)).map((n) => piece(n));
  const messages = Object.entries(pieces).filter(([n]) => n.startsWith("_")).map(([, v]) => v);
  const cls = [node.attrs.class, "arranged", a.width && a.width !== "normal" ? `width-${a.width}` : "", a.center ? "centered" : ""].filter(Boolean).join(" ");
  const { screen: _s, ...el } = node;
  return { ...el, attrs: { ...node.attrs, class: cls }, children: h("div", {}, first, messages, blocks, rest).children };
}

// A question to confirm or a problem to read: never behind a closed fold.
function waits(nodes: readonly VNode[]): boolean {
  return nodes.some((n) => findAll(n, (e) => e.attrs.role === "alert" || (e.attrs.class ?? "").split(" ").some((c) => c === "confirm" || c === "error")).length > 0);
}
