// A tiny node tree for the admin shell. Renderers return these plain objects;
// `dom.ts` turns them into real DOM nodes with createElement, createTextNode
// and setAttribute only. There is no way to express an HTML string here, so
// plugin-supplied text (labels, row values, approval content) can only ever
// become a text node (CLAUDE.md risk 2: inbound text is data).
//
// This module has no DOM dependency, so `node --test` can render a whole page
// and inspect the tree.

import type { PieceItem } from "../../contract/v0/screens.ts";
import type { CardContent, CardNode } from "./client.ts";

export type FormValues = Record<string, string | boolean>;
// Issue #262: the file chosen in each file input that has one, by name.
export type FormFiles = Record<string, Blob>;

export type Handlers = {
  // Called with the named control values of the form (and the submit button's
  // name and value, like FormData). May return a promise; tests await it.
  // A file input is not in `values`; its chosen file is in `files`.
  submit?: (values: FormValues, files: FormFiles) => void | Promise<void>;
  click?: () => void | Promise<void>;
  // On a text box: called with what the box holds each time the person
  // changes it (a key, a paste, the search box's own clear button).
  input?: (value: string) => void;
  // Issue #261: the label a button shows while its click (or a form's
  // submit button while its submit) runs, such as "Sending…". The control
  // is disabled until the request returns; the rest of the page stays.
  busy?: string;
  // On a <details>: called with its new state when the person opens or
  // closes it (issue #260), so the next render keeps it as they left it.
  // The page is not drawn again.
  toggle?: (open: boolean) => void;
};

export type VElement = {
  readonly kind: "el";
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly on: Handlers;
  readonly children: readonly VNode[];
  // Issue #301: only on the node pluginCard makes, the card it draws.
  readonly card?: CardContent;
  // Only on a screen of the app (arrange.ts): its pieces, which an active
  // layout may arrange. Never drawn from here.
  readonly screen?: { readonly id: string; readonly pieces: Readonly<Record<string, Child>>; readonly items?: Readonly<Record<string, readonly PieceItem[]>> };
};

export type VText = { readonly kind: "text"; readonly text: string };

export type VNode = VElement | VText;

// Elements the shell may create. No script, style, iframe, object, embed,
// svg or template: nothing that can run code or parse markup. A frame is
// built only by previewFrame below, never by h().
const TAGS = new Set([
  "a", "article", "aside", "button", "caption", "code", "dd", "del", "details", "div", "dl", "dt", "em", "fieldset",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "header", "img", "input", "ins", "kbd", "label", "legend",
  "li", "main", "nav", "ol", "option", "p", "pre", "section", "select", "small", "span", "strong", "summary", "table",
  "tbody", "td", "textarea", "th", "thead", "time", "tr", "ul",
]);

// Attributes the shell may set. No event handler attributes (on*), no style,
// no iframe source documents, no formaction. href and src are filtered again by `safeUrl`.
const ATTRS = new Set([
  "accept", "alt", "aria-activedescendant", "aria-autocomplete", "aria-busy", "aria-controls", "aria-current", "aria-expanded", "aria-haspopup", "aria-hidden", "aria-invalid", "aria-keyshortcuts", "aria-label", "aria-live", "aria-modal", "aria-pressed", "aria-selected", "autocomplete", "checked", "class", "colspan", "datetime", "disabled",
  "for", "formnovalidate", "hidden", "href", "id", "max", "min", "name", "open", "placeholder", "referrerpolicy", "rel", "required", "role",
  "rows", "scope", "selected", "spellcheck", "src", "step", "tabindex", "target", "title", "type", "value",
]);

export type Attrs = Record<string, string | number | boolean | null | undefined>;
export type Child = VNode | string | number | null | undefined | false | readonly Child[];

export function text(value: string): VText {
  return { kind: "text", text: value };
}

// h("p", { class: "x" }, "hello", h("strong", {}, name))
// Strings become text nodes. Boolean attributes are set when true and left
// out when false. An unknown tag or attribute is a programming error.
export function h(tag: string, attrs: Attrs = {}, ...children: Child[]): VElement {
  return el(tag, attrs, {}, children);
}

// Same as h, with event handlers.
export function hOn(tag: string, attrs: Attrs, on: Handlers, ...children: Child[]): VElement {
  return el(tag, attrs, on, children);
}

function el(tag: string, attrs: Attrs, on: Handlers, children: Child[]): VElement {
  if (!TAGS.has(tag)) throw new Error(`shell: tag <${tag}> is not allowed`);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) {
    if (!ATTRS.has(name)) throw new Error(`shell: attribute ${name} is not allowed`);
    if (value === null || value === undefined || value === false) continue;
    out[name] = value === true ? "" : String(value);
  }
  return { kind: "el", tag, attrs: out, on, children: flatten(children) };
}

function flatten(children: readonly Child[]): VNode[] {
  const out: VNode[] = [];
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) out.push(...flatten(c));
    else if (typeof c === "string" || typeof c === "number") out.push(text(String(c)));
    else out.push(c as VNode);
  }
  return out;
}

// What a frame may show, all same origin and served by the kernel under a
// CSP with `sandbox` (opaque origin, no script, no forms): the page
// a gate sign-off asks to publish (GET /api/approvals/<id>/content,
// and /content/bare with styles refused), the samples View of a send
// approval (/samples), or a plugin's View.
// Also the View a kind names as its preview, for one thing (docs/store.md
// section 8). And a theme's sample, which the kernel writes from the theme's
// checked values (issue #259).
const KIND = String.raw`[a-z][a-z0-9-]{1,39}\.[a-z][a-zA-Z0-9]{0,47}`;
// A View's frame may carry the person's light or dark choice (issue #280).
const MODE = String.raw`(?:\?mode=(?:light|dark|system))?`;
// A View's address (a plugin View, a kind's preview, an approval's samples),
// which takes the person's mode.
const VIEW_PATH = new RegExp(String.raw`^\/api\/(approvals\/[A-Za-z0-9_-]{1,100}\/samples|plugins\/[a-z][a-z0-9-]{0,39}\/views\/[a-z][a-z0-9-]{0,39}|store\/${KIND}\/[A-Za-z0-9_-]{1,100}\/view)$`);

// A View's address with the person's light or dark choice in this browser
// added, so the View follows it; any other address as it is.
export function withMode(src: string, mode: string | null | undefined): string {
  return (VIEW_PATH.test(src) || /^\/api\/plugins\/[a-z][a-z0-9-]{1,39}\/experiences\/[a-z][a-zA-Z0-9]{0,47}\/frame$/.test(src)) &&(mode === "light" || mode === "dark" || mode === "system") ? `${src}?mode=${mode}` : src;
}
const PREVIEW_PATH = new RegExp(
  String.raw`^\/api\/(approvals\/[A-Za-z0-9_-]{1,100}\/(?:content(?:\/bare)?|samples${MODE}|flow\/[a-z][a-z0-9-]{0,39})|plugins\/[a-z][a-z0-9-]{0,39}\/views\/[a-z][a-z0-9-]{0,39}${MODE}|store\/${KIND}\/[A-Za-z0-9_-]{1,100}\/view${MODE}|kit\/sample|theme\/sample\?t=[A-Za-z0-9_-]{1,8000})$`,
);

export function isPreviewPath(value: string): boolean {
  return PREVIEW_PATH.test(value);
}

// The only way to make a frame: the source must be a preview path and the
// `sandbox` attribute is fixed to the empty value (every restriction on).
// dom.ts checks both again. Throws on any other source.
export function previewFrame(src: string, title: string, cls: string): VElement {
  if (!isPreviewPath(src)) throw new Error("shell: a frame may only show an approval's content or a plugin's View");
  return { kind: "el", tag: "iframe", attrs: { src, sandbox: "", title, class: cls, referrerpolicy: "no-referrer", loading: "lazy" }, on: {}, children: [] };
}

// Issue #296: an experience frame, the one frame that runs script. Its
// address is the kernel's frame document for one experience (served under
// a CSP with `sandbox allow-scripts` and no network); its `sandbox` is fixed
// to exactly `allow-scripts` (no same origin, forms, popups, top navigation
// or downloads). `key` names the frame's channel (experience.ts); dom.ts
// checks the address and the sandbox again and hands the element to it.
const EXPERIENCE_PATH = new RegExp(String.raw`^\/api\/plugins\/[a-z][a-z0-9-]{1,39}\/experiences\/[a-z][a-zA-Z0-9]{0,47}\/frame${MODE}$`);
export function isExperiencePath(value: string): boolean {
  return EXPERIENCE_PATH.test(value);
}
export const EXPERIENCE_SANDBOX = "allow-scripts";
export function experienceFrame(plugin: string, id: string, key: string, title: string, cls: string): VElement {
  const src = `/api/plugins/${plugin}/experiences/${id}/frame`;
  if (!isExperiencePath(src) || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new Error("shell: not an experience frame");
  return { kind: "el", tag: "iframe", attrs: { src, sandbox: EXPERIENCE_SANDBOX, title, class: cls, referrerpolicy: "no-referrer", "data-experience": key }, on: {}, children: [] };
}


// Issue #301: a plugin's card, checked by the kernel, which dom.ts draws in
// a shadow root (card-host.ts) with no HTML parsing. `open` is the thing's
// address in the app, where a click on the card goes; the children are the
// shell's own text card, shown when the card cannot be drawn. The card's
// tree is a property of the node, never an attribute.
export function pluginCard(content: CardContent, open: string, fallback: readonly Child[]): VElement {
  if (!open.startsWith("#/store/")) throw new Error("shell: a card opens a thing of the store");
  return { kind: "el", tag: "os-card", attrs: { href: open }, on: {}, children: flatten(fallback), card: content };
}
// A piece of an app screen drawn with a component of the design kit
// (arrange.ts): the app's own words in the kit's template, in a shadow root
// like a plugin's card. `fallback`: the app's own drawing of the piece.
export function partCard(nodes: readonly CardNode[], css: string, fallback: Child): VElement {
  return { kind: "el", tag: "os-part", attrs: {}, on: {}, children: flatten([fallback]), card: { nodes, css } };
}
export function cardContent(node: VElement): CardContent | undefined {
  return node.tag === "os-card" || node.tag === "os-part" ? node.card : undefined;
}

// href and src: only http(s) URLs and same-origin absolute paths. Anything
// else (javascript:, data:, protocol-relative //host) is dropped.
export function safeUrl(value: string): boolean {
  if (/^\/(?![/\\])/.test(value)) return true;
  if (value.startsWith("#/")) return true;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// Helpers for tests and for the renderers.

export function textContent(node: VNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(textContent).join("");
}

export function findAll(node: VNode, match: (el: VElement) => boolean): VElement[] {
  const out: VElement[] = [];
  const walk = (n: VNode) => {
    if (n.kind !== "el") return;
    if (match(n)) out.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}
