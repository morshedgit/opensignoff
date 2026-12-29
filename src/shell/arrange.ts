// The app's screens as pieces (contract/v0/screens.ts). A view builds its
// screen with `screen`: the pieces by name, drawn in the app's own order. An
// active layout may arrange them; `arrange` does that for the whole page,
// once, before it is shown (routes.ts), so no view knows about layouts.
import { fillItems, SCREENS, type Arrangement, type Block, type PieceItem, type ScreensDecl } from "../../contract/v0/screens.ts";
import type { CardNode } from "./client.ts";
import { findAll, h, hOn, partCard, type Attrs, type Child, type VElement, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type Pieces = Record<string, Child>;
// What the active layout and kit give: the arrangements, and the kit's
// components a layout draws a piece with.
export type Look = { readonly screens?: ScreensDecl; readonly parts?: Readonly<Record<string, readonly CardNode[]>>; readonly css?: string; readonly folds?: Map<string, boolean> };

// A screen: `pieces` in the app's own order. A name starting with "_" is a
// message (what a save said, a problem): it is always shown, first. `build`
// says how the app itself lays the pieces out, when not one after another;
// `items` is what a kit component would draw of a piece.
export function screen(id: keyof typeof SCREENS & string, attrs: Attrs, pieces: Pieces, o: { build?: (p: Pieces) => Child; tag?: string; items?: Record<string, readonly PieceItem[]> } = {}): VElement {
  const known = SCREENS[id].pieces;
  for (const name of Object.keys(pieces)) if (!name.startsWith("_") && !Object.hasOwn(known, name)) throw new Error(`shell: ${name} is not a piece of the screen ${id}`);
  return { ...h(o.tag ?? "section", attrs, o.build ? o.build(pieces) : Object.values(pieces)), screen: { id, pieces, ...(o.items ? { items: o.items } : {}) } };
}

export function arrange(node: VNode, look: Look | null): VNode {
  if (node.kind !== "el") return node;
  const s = node.screen;
  const a = s && look?.screens && Object.hasOwn(look.screens, s.id) ? look.screens[s.id] : undefined;
  const { screen: _pieces, ...own } = node;
  const at: VElement = s && a ? arranged(node, a, look!) : own;
  return { ...at, children: at.children.map((c) => arrange(c, look)) };
}

function arranged(node: VElement, a: Arrangement, look: Look): VElement {
  const { id, pieces, items } = node.screen!;
  const known = SCREENS[id].pieces;
  const placed = new Set<string>();
  const piece = (name: string, as?: string): VNode | null => {
    if (!Object.hasOwn(known, name) || placed.has(name)) return null;
    placed.add(name);
    const template = as && look.parts && Object.hasOwn(look.parts, as) ? look.parts[as] : undefined;
    const lines = items?.[name];
    if (template && lines) return lines.length ? h("div", { class: `piece piece-${name}` }, partCard(fillItems(template as never, lines) as readonly CardNode[], look.css ?? "", pieces[name])) : null;
    const box = h("div", { class: `piece piece-${name}` }, pieces[name]);
    return box.children.length ? box : null;
  };
  const block = (b: Block, key: string): VNode | null => {
    const name = typeof b === "string" ? b : b && typeof b === "object" && "piece" in b ? b.piece : null;
    if (name !== null) return piece(name, typeof b === "string" ? undefined : (b as { as?: string }).as);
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
