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
// svg or template: nothing that can run code or parse markup.
const TAGS = new Set([
  "a", "article", "aside", "button", "caption", "code", "dd", "del", "details", "div", "dl", "dt", "em", "fieldset",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "header", "img", "input", "ins", "label", "legend",
  "li", "main", "nav", "ol", "option", "p", "pre", "section", "select", "small", "span", "strong", "summary", "table",
  "tbody", "td", "textarea", "th", "thead", "time", "tr", "ul",
]);

// Attributes the shell may set. No event handler attributes (on*), no style,
// no iframe source documents, no formaction. href and src are filtered again by `safeUrl`.
const ATTRS = new Set([
  "alt", "aria-busy", "autocomplete", "aria-current", "aria-label", "aria-live", "checked", "class", "colspan", "datetime", "disabled",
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
