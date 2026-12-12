// A tiny node tree for the admin shell. Renderers return these plain objects;
// `dom.ts` turns them into real DOM nodes with createElement, createTextNode
// and setAttribute only. There is no way to express an HTML string here, so
// plugin-supplied text (labels, row values, approval content) can only ever
// become a text node (CLAUDE.md risk 2: inbound text is data).
//
// This module has no DOM dependency, so `node --test` can render a whole page
// and inspect the tree.

export type FormValues = Record<string, string | boolean>;

export type Handlers = {
  // Called with the named control values of the form (and the submit button's
  // name and value, like FormData). May return a promise; tests await it.
  submit?: (values: FormValues) => void | Promise<void>;
  click?: () => void | Promise<void>;
  // On a text box: called with what the box holds each time the person
  // changes it (a key, a paste, the search box's own clear button).
  input?: (value: string) => void;
  // On a plugin view frame only: the last value the view posted
  // ({ opensignoff: "value", value }), at most 64 KiB of JSON.
  message?: (value: unknown) => void;
};

export type VElement = {
  readonly kind: "el";
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly on: Handlers;
  readonly children: readonly VNode[];
};

export type VText = { readonly kind: "text"; readonly text: string };

export type VNode = VElement | VText;

// Elements the shell may create. No script, style, iframe, object, embed,
// svg or template: nothing that can run code or parse markup. The one frame
// the shell shows (a page sign-off's preview, issue #93) is built only by
// previewFrame below, never by h().
const TAGS = new Set([
  "a", "article", "aside", "button", "caption", "code", "dd", "del", "details", "div", "dl", "dt", "em", "fieldset",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "header", "img", "input", "ins", "label", "legend",
  "li", "main", "nav", "ol", "option", "p", "pre", "section", "select", "small", "span", "strong", "summary", "table",
  "tbody", "td", "textarea", "th", "thead", "time", "tr", "ul",
]);

// Attributes the shell may set. No event handler attributes (on*), no style,
// no iframe source documents, no formaction. href and src are filtered again by `safeUrl`.
const ATTRS = new Set([
  "alt", "aria-busy", "aria-controls", "aria-current", "aria-expanded", "aria-hidden", "aria-label", "aria-live", "autocomplete", "checked", "class", "colspan", "datetime", "disabled",
  "for", "hidden", "href", "id", "max", "min", "name", "open", "placeholder", "referrerpolicy", "rel", "required", "role",
  "rows", "scope", "selected", "src", "step", "target", "title", "type", "value",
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

// The kernel's preview of a page waiting for sign-off (docs/public.md
// section 6): GET /api/pages/preview/<ticketId>, same origin. The kernel
// serves it under its own CSP with `sandbox` (opaque origin, no script, no
// forms) and only its own signed image links.
// A page preview, or the HTML version of a campaign email on its card.
const PREVIEW_PATH = /^\/api\/(pages\/preview\/[A-Za-z0-9_-]{1,100}|approvals\/[A-Za-z0-9_-]{1,100}\/email\/[0-9]{1,2})$/;
// A plugin's View component (contract 0.5): served by the kernel under a CSP
// that lets only its own inline script run.
const VIEW_PATH = /^\/api\/plugins\/[a-z][a-z0-9-]{0,39}\/views\/[a-z][a-z0-9-]{0,39}$/;
export function isViewPath(value: string): boolean {
  return VIEW_PATH.test(value);
}

export function isPreviewPath(value: string): boolean {
  return PREVIEW_PATH.test(value);
}

// The only way to make a frame: the source must be a preview path and the
// `sandbox` attribute is fixed to the empty value (every restriction on).
// dom.ts checks both again. Throws on any other source.
export function previewFrame(src: string, title: string, cls: string): VElement {
  if (!isPreviewPath(src)) throw new Error("shell: a frame may only show /api/pages/preview/<id>");
  return { kind: "el", tag: "iframe", attrs: { src, sandbox: "", title, class: cls, referrerpolicy: "no-referrer", loading: "lazy" }, on: {}, children: [] };
}

// A plugin view frame: scripts on, nothing else (no same-origin, no forms,
// no popups, no navigation of the shell). dom.ts checks the path again.
export function viewFrame(src: string, title: string, cls: string, onValue?: (value: unknown) => void): VElement {
  if (!isViewPath(src)) throw new Error("shell: a view frame may only show /api/plugins/<name>/views/<id>");
  return { kind: "el", tag: "iframe", attrs: { src, sandbox: "allow-scripts", title, class: cls, referrerpolicy: "no-referrer" }, on: onValue ? { message: onValue } : {}, children: [] };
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
