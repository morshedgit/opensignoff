// A plugin's card in a kind's list (issue #301, docs/store.md section 10),
// drawn in a shadow root so its styles cannot leak into the app or the
// app's into it. The kernel checked the card (worker/kernel/card-sanitizer.ts,
// the security boundary) and sends it as a tree, never as HTML: this module
// builds it with createElement, setAttribute and appendChild only, and
// checks each element, attribute and address again against the same
// allow-lists, dropping anything else. Nothing here parses markup or runs
// script. The CSS goes in a constructable stylesheet adopted by the shadow
// root, which the app's CSP (style-src 'self') allows, where a <style> or a
// style attribute would be blocked; the theme's --os-* variables reach it
// through inheritance.
import type { CardContent, CardNode } from "./client.ts";

// The kernel's allow-lists (card-sanitizer.ts), as the shell checks again.
const TAGS = new Set([
  "a", "strong", "em", "b", "i", "u", "s", "small", "mark", "sub", "sup", "abbr", "q", "cite", "code", "br", "img", "span", "time",
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "hr", "blockquote", "pre", "ul", "ol", "dl", "figure", "table", "section", "article", "header", "footer", "aside", "div", "details", "address",
  "li", "dt", "dd", "figcaption", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "summary",
]);
const GLOBAL = new Set(["class", "id", "lang", "dir", "title"]);
const BY_TAG: Record<string, readonly string[]> = {
  a: ["href", "target", "rel"],
  img: ["src", "alt", "width", "height", "loading", "decoding"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  time: ["datetime"],
  details: ["open"],
};
const FILE_SRC = /^\/api\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_ROUTE = /^#\/store\/[A-Za-z0-9._~%/-]{0,300}$/;
// The shell's own rules in every card: the card's box, images that fit.
export const CARD_BASE_CSS = ":host{display:block;overflow:hidden;contain:content;color:var(--os-text);font:inherit}img{max-width:100%;height:auto}a{color:var(--os-accent)}";
const MAX_NODES = 2000;

export function cardAttrAllowed(tag: string, name: string, value: string): boolean {
  if (!GLOBAL.has(name) && !(BY_TAG[tag] ?? []).includes(name)) return false;
  if (name === "href") return APP_ROUTE.test(value) || /^https:\/\/[^\s\\]+$/.test(value);
  if (name === "src") return FILE_SRC.test(value);
  if (name === "target") return value === "_blank";
  if (name === "rel") return value === "noopener noreferrer";
  return true;
}

type Doc = { createElement(tag: string): Element; createTextNode(text: string): Text };
type Parent = { appendChild(node: Node): Node };

// Builds the card's tree under `parent`; false when it holds anything the
// allow-lists do not, so the caller shows the text card instead.
export function buildCard(nodes: readonly CardNode[], parent: Parent, doc: Doc, budget = { left: MAX_NODES }): boolean {
  for (const n of nodes) {
    if (--budget.left < 0) return false;
    if (typeof n === "string") {
      parent.appendChild(doc.createTextNode(n));
      continue;
    }
    if (!Array.isArray(n) || n.length !== 3) return false;
    const [tag, attrs, children] = n;
    if (typeof tag !== "string" || !TAGS.has(tag) || !Array.isArray(attrs) || !Array.isArray(children)) return false;
    const el = doc.createElement(tag);
    for (const a of attrs) {
      if (!Array.isArray(a) || typeof a[0] !== "string" || typeof a[1] !== "string" || !cardAttrAllowed(tag, a[0], a[1])) return false;
      el.setAttribute(a[0], a[1]);
    }
    if (!buildCard(children, el, doc, budget)) return false;
    parent.appendChild(el);
  }
  return true;
}

// The card's host: a div whose closed shadow root holds the card, returned in
// the app's frame (a div that clips it). A click on
// the card that is not on one of its links opens the thing (`open`); the
// card's own links work as links. Null when the browser has no shadow DOM or
// the card does not pass the checks, so the caller shows its text card.
// `part`: a component of the design kit with the app's own words, on one of
// its screens: it opens nothing and is as tall as it needs.
export function cardHost(content: CardContent, open: () => void, doc: Doc, part = false): Element | null {
  const host = doc.createElement("div") as Element & { attachShadow?: (o: { mode: "closed" }) => ShadowRoot };
  if (typeof host.attachShadow !== "function") return null;
  const root = host.attachShadow({ mode: "closed" });
  const Sheet = (globalThis as { CSSStyleSheet?: new () => CSSStyleSheet }).CSSStyleSheet;
  if (Sheet) {
    const sheets: CSSStyleSheet[] = [];
    for (const text of [CARD_BASE_CSS, content.kit, content.css]) {
      if (!text) continue;
      const s = new Sheet();
      // replaceSync ignores @import; the kernel refused it anyway.
      s.replaceSync(text);
      sheets.push(s);
    }
    (root as ShadowRoot & { adoptedStyleSheets: CSSStyleSheet[] }).adoptedStyleSheets = sheets;
  }
  if (!buildCard(content.nodes, root, doc)) return null;
  host.setAttribute("class", part ? "slot-card slot-part" : "slot-card");
  root.addEventListener("click", (event) => {
    const t = event.target as { closest?: (s: string) => unknown } | null;
    if (t && typeof t.closest === "function" && t.closest("a[href], summary")) return;
    open();
  });
  // The app's own box around the host: whatever the card's CSS does to the
  // host, the frame clips it to the card's place (overflow: clip and paint
  // containment in shell.css), so it cannot cover the next card or take its
  // clicks.
  const frame = doc.createElement("div");
  frame.setAttribute("class", part ? "slot-card-frame slot-part-frame" : "slot-card-frame");
  frame.appendChild(host);
  return frame;
}
