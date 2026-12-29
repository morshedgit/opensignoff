// The kernel's card sanitizer (issue #301, docs/store.md section 10): the
// security boundary for a plugin's card in a kind's list. A card is drawn by
// the shell in a shadow root on the app's own origin, so what reaches the
// shell must be inert markup and contained styles, decided here on the
// server with allow-lists (elements, attributes, URL schemes, CSS at-rules,
// selectors, properties and functions), never deny-lists.
//
// Ported from the public page sanitizer of issue #75 (removed with public
// page checks in #239): the same strict hand-written tokenizer with no error
// recovery. Anything a browser would repair (an unclosed element, a stray or
// misnested end tag, a `<p>` closed early by a block element, a table cell
// outside a row) is refused, so the tree the kernel builds is the tree the
// browser builds from the kernel's output, and the output is the kernel's
// own serialization, never the plugin's text. It refuses rather than strips:
// a card with any problem is not shown, and the shell draws the kernel's own
// text card in its place.
//
// What a card may hold:
// - elements: text-level and block content, lists, tables, details, img;
//   no script, style attributes, forms, frames, base, meta, link, object,
//   svg or math, nothing unknown;
// - links: https: (opened in a new tab, no referrer) or an app route
//   `#/store/...`; nothing relative, protocol-relative or other schemes;
// - images: only workspace files, `/api/files/<id>` on the app's origin
//   (the app's CSP, `img-src 'self'`, stays as it is, so data: images are
//   refused too);
// - `<style>` elements, whose text is checked as CSS and returned apart from
//   the markup: rules under @media, @supports or @container, selectors with
//   no attribute, universal or :has() parts, an allow-list of properties
//   (position only static, relative or absolute) and functions, url() only
//   to workspace files, and the theme's `--os-*` variables only read through
//   var(), never set.
//
// Pure: no store, no routes. The kernel (api.ts) runs it on every card.

export type CardProblem = { code: string; message: string; where: string };
// The checked card as a tree the shell builds with createElement and
// setAttribute, never parsing HTML: text, or [tag, attributes, children].
export type CardNode = string | [string, [string, string][], CardNode[]];
// `html` is the same card serialized (what the tree is, as HTML).
export type CardOk = { ok: true; html: string; nodes: CardNode[]; css: string };
export type CardResult = CardOk | { ok: false; problems: CardProblem[] };

export const CARD_LIMITS = {
  // The card's html as the plugin returned it, styles included.
  bytes: 20 * 1024,
  elements: 500,
  depth: 32,
  problems: 20,
};

const FILE_ID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
const FILE_SRC = new RegExp(`^/api/files/${FILE_ID}$`);
// An app route a card may link to: a kind's list or one thing.
const APP_ROUTE = /^#\/store\/[A-Za-z0-9._~%/-]{0,300}$/;
const NAME_TOKEN = /^[A-Za-z0-9_-]+$/;

// --- The allowlist -----------------------------------------------------------

const VOID = new Set(["br", "hr", "img"]);
// Phrasing content: the only children allowed inside a phrasing-only parent.
const PHRASING = new Set(["a", "strong", "em", "b", "i", "u", "s", "small", "mark", "sub", "sup", "abbr", "q", "cite", "code", "br", "img", "span", "time"]);
// Elements whose content must be phrasing. `a` is not here: it takes the
// content model of its parent, as in HTML.
const PHRASING_ONLY = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "summary", ...[...PHRASING].filter((t) => t !== "a")]);
const FLOW = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "hr", "blockquote", "pre", "ul", "ol", "dl", "figure", "table", "section", "article", "header", "footer", "aside", "div", "details", "address"]);
const STRUCTURAL = new Set(["li", "dt", "dd", "figcaption", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "summary"]);
export const CARD_ELEMENTS = new Set([...PHRASING, ...FLOW, ...STRUCTURAL]);

// Where an element may stand. A missing entry means: anywhere its content
// model allows.
const PARENTS: Record<string, string[]> = {
  li: ["ul", "ol"],
  dt: ["dl"],
  dd: ["dl"],
  caption: ["table"],
  thead: ["table"],
  tbody: ["table"],
  tfoot: ["table"],
  tr: ["thead", "tbody", "tfoot"],
  th: ["tr"],
  td: ["tr"],
  summary: ["details"],
  figcaption: ["figure"],
};
// Parents whose children are only the listed elements and whitespace.
const ONLY_CHILDREN: Record<string, string[]> = {
  ul: ["li"],
  ol: ["li"],
  dl: ["dt", "dd"],
  table: ["caption", "thead", "tbody", "tfoot"],
  thead: ["tr"],
  tbody: ["tr"],
  tfoot: ["tr"],
  tr: ["th", "td"],
};

const GLOBAL_ATTRS = new Set(["class", "id", "lang", "dir", "title"]);
const ELEMENT_ATTRS: Record<string, string[]> = {
  a: ["href"],
  img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
  time: ["datetime"],
  details: ["open"],
};

// Named character references the kernel understands. Each needs its `;`. Any
// other name is refused rather than guessed: browsers know about 2,200 names,
// and some of them match without a semicolon (`&notit;` reads as "¬it;").
// The Latin-1 names, U+00A0 to U+00FF in order, as in HTML 4.
const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const NAMED: Record<string, string> = {
  ...Object.fromEntries(LATIN1.split(" ").map((name, i) => [name, String.fromCharCode(0xa0 + i)])),
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  trade: "™", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", bull: "•", euro: "€",
  sol: "/", bsol: "\\", colon: ":", Tab: "\t", NewLine: "\n",
  period: ".", comma: ",", excl: "!", num: "#", lpar: "(", rpar: ")", percnt: "%", ast: "*", plus: "+",
  equals: "=", quest: "?", commat: "@", dollar: "$", larr: "←", rarr: "→", uarr: "↑", darr: "↓", check: "✓",
};

// --- Problems ----------------------------------------------------------------

class Problems {
  list: CardProblem[] = [];
  add(code: string, message: string, where: string) {
    if (this.list.length < CARD_LIMITS.problems) this.list.push({ code, message, where });
  }
  get full() {
    return this.list.length >= CARD_LIMITS.problems;
  }
}

// Line starts are found once; each problem's position is a binary search.
function locator(text: string, prefix = ""): (at: number) => string {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return `${prefix}line ${lo + 1}, column ${at - starts[lo] + 1}`;
  };
}

// Control characters other than tab and line feed are refused everywhere,
// after CR LF and CR become LF (as the browser's input stream does).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// Bidi embeddings, overrides and isolates: text that reads one way and is
// stored another (a link that shows "moc.elpmaxe"). Refused, written or as
// a character reference.
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;

// --- Character references -----------------------------------------------------

// Decodes `&...;` in text or an attribute value. Returns null and reports a
// problem for anything that is not exactly a known reference. A bare `&`
// followed by something that cannot start a reference stays as text.
function decode(raw: string, problems: Problems, where: (offset: number) => string, base: number): string | null {
  if (!raw.includes("&")) return raw;
  let out = "";
  let ok = true;
  for (let i = 0; i < raw.length; ) {
    if (problems.full) return null;
    const c = raw[i];
    if (c !== "&") {
      out += c;
      i++;
      continue;
    }
    const next = raw[i + 1] ?? "";
    if (!/[A-Za-z0-9#]/.test(next)) {
      out += "&";
      i++;
      continue;
    }
    const m = /^&(#[xX][0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/.exec(raw.slice(i, i + 40));
    if (!m) {
      problems.add("card.entity", "A character reference must be `&name;`, `&#123;` or `&#x7b;` with its semicolon. Write a bare `&` as `&amp;`.", where(base + i));
      ok = false;
      i++;
      continue;
    }
    const ref = m[1];
    let ch: string | undefined;
    if (ref[0] === "#") {
      const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      const allowed = n === 9 || n === 10 || (n >= 0x20 && n < 0x7f) || (n > 0x9f && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) && !BIDI.test(String.fromCodePoint(n)));
      if (allowed) ch = String.fromCodePoint(n);
      else {
        problems.add("card.entity", `The character reference &${ref}; is a control or bidi character, a surrogate or out of range.`, where(base + i));
        ok = false;
      }
    } else if (Object.hasOwn(NAMED, ref)) ch = NAMED[ref];
    else {
      problems.add("card.entity", `Unknown character reference &${ref};. Write the character itself, or a numeric reference such as &#x2014;.`, where(base + i));
      ok = false;
    }
    if (ch !== undefined) out += ch;
    i += m[0].length;
  }
  return ok ? out : null;
}

// --- The tree ------------------------------------------------------------------

type El = { tag: string; attrs: [string, string][]; children: Node[]; at: number };
type Node = El | string;
type Ctx = { problems: Problems; where: (offset: number) => string; styles: { text: string; at: number }[] };

const ATTR_NAME = /^[a-z][a-z0-9-]*$/;
const MAX_ATTRIBUTES = 8;
// Sticky expressions, matched at an index without copying the input.
const TAG_OPEN = /<(\/?)([A-Za-z][A-Za-z0-9-]*)/y;
const END_TAG_REST = /[\t\n\f ]*>/y;
const SPACE = /[\t\n\f ]*/y;
const ATTRIBUTE = /([A-Za-z][A-Za-z0-9-]*)(?:[\t\n\f ]*=[\t\n\f ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f "'=<>`]+)))?/y;
const STYLE_END = /<\/style[\t\n\f ]*>/gi;
const matchAt = (re: RegExp, src: string, i: number) => {
  re.lastIndex = i;
  return re.exec(src);
};

function parseFragment(src: string, ctx: Ctx): El {
  const { problems, where } = ctx;
  const root: El = { tag: "#root", attrs: [], children: [], at: 0 };
  const stack: El[] = [root];
  let elements = 0;
  let i = 0;
  let text = "";
  let textAt = 0;
  // True right after a <pre> start tag: a browser drops one line feed there.
  let afterPre = false;

  const flushText = () => {
    if (text === "") return;
    const decoded = decode(text, problems, where, textAt);
    if (decoded !== null) addText(decoded, textAt);
    text = "";
  };
  const addText = (t: string, at: number) => {
    const parent = stack[stack.length - 1];
    if (ONLY_CHILDREN[parent.tag] && /[^\t\n\f\r ]/.test(t)) {
      problems.add("card.nesting", `Text cannot stand directly inside <${parent.tag}>; a browser would move it.`, where(at));
      return;
    }
    const last = parent.children[parent.children.length - 1];
    if (typeof last === "string") parent.children[parent.children.length - 1] = last + t;
    else parent.children.push(t);
  };

  while (i < src.length && !problems.full) {
    const c = src[i];
    if (c !== "<") {
      if (text === "") textAt = i;
      if (afterPre && c === "\n") {
        afterPre = false;
        i++;
        continue;
      }
      afterPre = false;
      text += c;
      i++;
      continue;
    }
    afterPre = false;
    const at = i;
    const rest = src.slice(i, i + 16);
    if (rest.startsWith("<!--")) {
      problems.add("card.comment", "Comments are not allowed in a card.", where(at));
      const end = src.indexOf("-->", i + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (rest.startsWith("<!") || rest.startsWith("<?")) {
      problems.add("card.markup", "Doctypes, markup declarations, CDATA sections and processing instructions are not allowed in a card.", where(at));
      const end = src.indexOf(">", i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const tag = matchAt(TAG_OPEN, src, i);
    if (!tag) {
      problems.add("card.markup", "A `<` that does not start a tag must be written `&lt;`.", where(at));
      i++;
      continue;
    }
    flushText();
    const closing = tag[1] === "/";
    const name = tag[2].toLowerCase();
    i += tag[0].length;
    if (closing) {
      const m = matchAt(END_TAG_REST, src, i);
      if (!m) {
        problems.add("card.markup", `The end tag </${name}> is malformed: it takes no attributes and ends with \`>\`.`, where(at));
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        continue;
      }
      i += m[0].length;
      const top = stack[stack.length - 1];
      if (VOID.has(name)) {
        problems.add("card.markup", `<${name}> has no end tag.`, where(at));
      } else if (top.tag !== name) {
        let open = stack.length - 1;
        while (open > 0 && stack[open].tag !== name) open--;
        if (open <= 0) problems.add("card.mismatch", `</${name}> has no matching open <${name}>.`, where(at));
        else {
          problems.add("card.mismatch", `</${name}> closes <${name}> while <${top.tag}> (opened at ${where(top.at)}) is still open. Close elements in order.`, where(at));
          stack.length = open;
        }
      } else stack.pop();
      continue;
    }
    // A start tag: attributes, then `>` or `/>`.
    const attrs: [string, string, number][] = [];
    let selfClosing = false;
    let bad = false;
    for (;;) {
      if (problems.full || attrs.length > MAX_ATTRIBUTES) {
        if (!problems.full) problems.add("card.attribute", `<${name}> has more attributes than any element allows.`, where(at));
        bad = true;
        break;
      }
      const ws = matchAt(SPACE, src, i)![0];
      i += ws.length;
      if (src.startsWith("/>", i)) {
        selfClosing = true;
        i += 2;
        break;
      }
      if (src[i] === ">") {
        i++;
        break;
      }
      if (i >= src.length) {
        problems.add("card.markup", `The start tag <${name}> is not closed with \`>\`.`, where(at));
        bad = true;
        break;
      }
      const a = matchAt(ATTRIBUTE, src, i);
      // Each attribute follows whitespace: `<p a="1"b="2">` and `<p"x">` are refused.
      if (!a || ws === "") {
        problems.add("card.markup", `The start tag <${name}> is malformed: attributes are \`name="value"\`, separated by spaces.`, where(i));
        bad = true;
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        break;
      }
      attrs.push([a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "", i]);
      i += a[0].length;
    }
    if (bad) continue;
    // A <style> element: its text, up to the first </style>, is the card's
    // CSS, checked on its own below. Only at the top level, with no
    // attributes; it never becomes part of the markup.
    if (name === "style") {
      if (attrs.length) problems.add("card.attribute", "<style> takes no attributes.", where(at));
      if (stack.length > 1) problems.add("card.nesting", "<style> may only stand at the top level of a card.", where(at));
      if (selfClosing) problems.add("card.markup", "<style/> is not allowed: close it with </style>.", where(at));
      STYLE_END.lastIndex = i;
      const end = STYLE_END.exec(src);
      if (!end) {
        problems.add("card.unclosed", "<style> is never closed.", where(at));
        break;
      }
      ctx.styles.push({ text: src.slice(i, end.index), at: i });
      i = end.index + end[0].length;
      continue;
    }
    if (++elements > CARD_LIMITS.elements) {
      problems.add("card.too-many-elements", `A card can have at most ${CARD_LIMITS.elements} elements.`, where(at));
      break;
    }
    const parent = stack[stack.length - 1];
    const el: El = { tag: name, attrs: [], children: [], at };
    const allowed = CARD_ELEMENTS.has(name);
    if (!allowed) problems.add("card.element", `<${name}> is not allowed in a card.`, where(at));
    if (selfClosing && !VOID.has(name)) {
      problems.add("card.markup", `<${name}/> is not allowed: only <br>, <hr> and <img> may end with \`/>\`. Close it with </${name}>.`, where(at));
    }
    if (allowed) checkPlacement(name, stack, ctx, at);
    checkAttributes(el, attrs, ctx);
    parent.children.push(el);
    if (!VOID.has(name) && !selfClosing) {
      if (stack.length > CARD_LIMITS.depth) {
        problems.add("card.too-deep", `Elements can be nested at most ${CARD_LIMITS.depth} levels deep in a card.`, where(at));
        break;
      }
      stack.push(el);
      if (name === "pre") afterPre = true;
    }
  }
  flushText();
  for (let k = stack.length - 1; k > 0; k--) problems.add("card.unclosed", `<${stack[k].tag}> is never closed.`, where(stack[k].at));
  return root;
}

function checkPlacement(name: string, stack: El[], ctx: Ctx, at: number) {
  const { problems, where } = ctx;
  const parent = stack[stack.length - 1];
  const only = ONLY_CHILDREN[parent.tag];
  if (only && !only.includes(name)) {
    if (parent.tag === "table" && name === "tr") {
      problems.add("card.nesting", "A <tr> cannot stand directly inside <table>: wrap the rows in <tbody> (or <thead> and <tfoot>).", where(at));
      return;
    }
    problems.add("card.nesting", `<${parent.tag}> can contain only ${only.map((t) => `<${t}>`).join(", ")}; a browser would move <${name}>.`, where(at));
    return;
  }
  const parents = PARENTS[name];
  if (parents && !parents.includes(parent.tag)) {
    problems.add("card.nesting", `<${name}> must be directly inside ${parents.map((t) => `<${t}>`).join(" or ")}.`, where(at));
    return;
  }
  const phrasingOnly = stack.find((e) => PHRASING_ONLY.has(e.tag));
  if (phrasingOnly && !PHRASING.has(name)) {
    problems.add("card.nesting", `<${name}> cannot be inside <${phrasingOnly.tag}>: a browser would end the <${phrasingOnly.tag}> early. Only text-level elements go there.`, where(at));
    return;
  }
  if (name === "a" && stack.some((e) => e.tag === "a")) problems.add("card.nesting", "A link cannot be inside another link.", where(at));
}

function checkAttributes(el: El, attrs: [string, string, number][], ctx: Ctx) {
  const { problems, where } = ctx;
  const seen = new Set<string>();
  for (const [name, raw, at] of attrs) {
    if (problems.full) return;
    if (seen.has(name)) {
      problems.add("card.attribute", `The attribute ${name} appears twice on <${el.tag}>.`, where(at));
      continue;
    }
    seen.add(name);
    if (!ATTR_NAME.test(name) || !(GLOBAL_ATTRS.has(name) || (ELEMENT_ATTRS[el.tag] ?? []).includes(name))) {
      problems.add("card.attribute", `The attribute ${name} is not allowed on <${el.tag}> in a card.`, where(at));
      continue;
    }
    const value = decode(raw, problems, where, at);
    if (value === null) continue;
    if (CONTROL.test(value.replace(/[\t\n]/g, ""))) {
      problems.add("card.attribute", `The attribute ${name} holds a control character.`, where(at));
      continue;
    }
    const v = attributeValue(el, name, value, ctx, at);
    if (v !== null) el.attrs.push([name, v]);
  }
  if (el.tag === "img" && !seen.has("src")) problems.add("card.attribute", '<img> needs src="/api/files/<file id>".', where(el.at));
}

function attributeValue(el: El, name: string, value: string, ctx: Ctx, at: number): string | null {
  const { problems, where } = ctx;
  switch (name) {
    case "class": {
      const tokens = value.split(/[\t\n\f ]+/).filter(Boolean);
      if (tokens.length === 0 || !tokens.every((t) => NAME_TOKEN.test(t))) {
        problems.add("card.class", "A class is letters, digits, `-` and `_`, separated by spaces.", where(at));
        return null;
      }
      return tokens.join(" ");
    }
    case "id":
      if (!NAME_TOKEN.test(value)) {
        problems.add("card.id", "An id is letters, digits, `-` and `_`.", where(at));
        return null;
      }
      return value;
    case "open":
      if (value !== "" && value.toLowerCase() !== "open") {
        problems.add("card.attribute", "open takes no value.", where(at));
        return null;
      }
      return "";
    case "width":
    case "height":
    case "colspan":
    case "rowspan":
      if (!/^[0-9]{1,4}$/.test(value)) {
        problems.add("card.attribute", `${name} must be a whole number.`, where(at));
        return null;
      }
      return value;
    case "dir":
      if (!["ltr", "rtl", "auto"].includes(value)) {
        problems.add("card.attribute", "dir must be ltr, rtl or auto.", where(at));
        return null;
      }
      return value;
    case "src":
      // A workspace file on the app's own origin, the address the app shows
      // files at. Nothing from another host, no data: or blob: images.
      if (!FILE_SRC.test(value)) {
        problems.add("card.src", "An image's src must be /api/files/<file id>, a file the workspace keeps. Images from other addresses and data: images are not allowed in a card.", where(at));
        return null;
      }
      return value;
    case "href":
      return cardHref(value, ctx, at);
    default:
      return value;
  }
}

// A link: an app route `#/store/...` as written, or an https: URL with a
// host and no credentials, written back as the URL parser reads it. The
// value is never resolved against a base, so `//host`, `/path` and `path`
// are refused, and so is every other scheme (javascript:, data:, http:,
// mailto:) however it is spelled: the check runs on the decoded value, and
// it must start with exactly "https://".
function cardHref(value: string, ctx: Ctx, at: number): string | null {
  const { problems, where } = ctx;
  if (APP_ROUTE.test(value)) return value;
  const refuse = () => {
    problems.add("card.href", "A link in a card is https://<host>/... or an app route #/store/...; other addresses are not allowed.", where(at));
    return null;
  };
  if (!value.startsWith("https://") || /[\s\\]/.test(value)) return refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse();
  }
  if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "") return refuse();
  return url.href;
}

// --- The serializer -------------------------------------------------------------

const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

// The attributes the kernel adds: an outside link opens in a new tab with
// no opener and no referrer, and an image loads when it is near the screen.
function served(n: El): [string, string][] {
  if (n.tag === "a" && n.attrs.some(([k, v]) => k === "href" && v.startsWith("https://"))) return [...n.attrs, ["target", "_blank"], ["rel", "noopener noreferrer"]];
  if (n.tag === "img") return [...n.attrs, ["loading", "lazy"], ["decoding", "async"]];
  return n.attrs;
}

function toNodes(nodes: Node[]): CardNode[] {
  return nodes.map((n) => (typeof n === "string" ? n : [n.tag, served(n), toNodes(n.children)]));
}

function serialize(nodes: Node[]): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") {
      out += escText(n);
      continue;
    }
    out += `<${n.tag}`;
    for (const [name, value] of served(n)) out += name === "open" ? " open" : ` ${name}="${escAttr(value)}"`;
    out += ">";
    if (VOID.has(n.tag)) continue;
    if (n.tag === "pre" && typeof n.children[0] === "string" && n.children[0].startsWith("\n")) out += "\n";
    out += serialize(n.children);
    out += `</${n.tag}>`;
  }
  return out;
}

// --- CSS -------------------------------------------------------------------------

type Tok =
  | { t: "ident" | "function" | "at" | "hash" | "string" | "url" | "delim"; v: string; at: number; end: number }
  | { t: "ws" | "num" | ":" | ";" | "," | "(" | ")" | "[" | "]" | "{" | "}" | "comment" | "cdo" | "cdc"; v: string; at: number; end: number };

const ALLOWED_AT = new Set(["media", "supports", "container"]);
const CSS_MAX_DEPTH = 8;
const unprefixed = (name: string) => name.toLowerCase().replace(/^-(webkit|moz|ms|o)-/, "");
const isNameStart = (c: string) => /[A-Za-z_\u0080-￿]/.test(c);
const isName = (c: string) => /[A-Za-z0-9_\-\u0080-￿]/.test(c);

// A CSS Syntax Level 3 tokenizer for the subset the checks allow. Backslash
// escapes are refused before it runs, so names need no unescaping.
function tokenizeCss(css: string, problems: Problems, where: (at: number) => string): Tok[] | null {
  const toks: Tok[] = [];
  let i = 0;
  const startsIdent = (k: number) => {
    const c = css[k] ?? "";
    if (c === "-") return isNameStart(css[k + 1] ?? "") || css[k + 1] === "-";
    return isNameStart(c);
  };
  const name = (k: number) => {
    let j = k;
    while (j < css.length && isName(css[j])) j++;
    return j;
  };
  while (i < css.length) {
    const at = i;
    const c = css[i];
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) {
        problems.add("css.syntax", "A comment is never closed.", where(at));
        return null;
      }
      i = end + 2;
      toks.push({ t: "comment", v: "", at, end: i });
    } else if (/[\t\n\f ]/.test(c)) {
      while (i < css.length && /[\t\n\f ]/.test(css[i])) i++;
      toks.push({ t: "ws", v: " ", at, end: i });
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c && css[j] !== "\n") j++;
      if (css[j] !== c) {
        problems.add("css.syntax", "A string is never closed on its line.", where(at));
        return null;
      }
      toks.push({ t: "string", v: css.slice(i + 1, j), at, end: j + 1 });
      i = j + 1;
    } else if (/[0-9]/.test(c) || ((c === "." || c === "+" || c === "-") && /[0-9]/.test(css[i + 1] ?? "")) || ((c === "+" || c === "-") && css[i + 1] === "." && /[0-9]/.test(css[i + 2] ?? ""))) {
      const m = /^[+-]?(?:[0-9]*\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(css.slice(i, i + 64))!;
      i += m[0].length;
      if (css[i] === "%") i++;
      else if (startsIdent(i)) i = name(i);
      toks.push({ t: "num", v: css.slice(at, i), at, end: i });
    } else if (startsIdent(i)) {
      const j = name(i);
      const v = css.slice(i, j);
      if (css[j] === "(") {
        if (v.toLowerCase() === "url") {
          // url( followed by optional space and a quote is a function; else a url token.
          let k = j + 1;
          while (/[\t\n\f ]/.test(css[k] ?? "")) k++;
          if (css[k] !== '"' && css[k] !== "'") {
            const close = css.indexOf(")", j + 1);
            const body = close < 0 ? "" : css.slice(j + 1, close).trim();
            if (close < 0 || /["'(\t\n\f ]/.test(body)) {
              problems.add("css.syntax", "A url( ... ) is malformed or never closed.", where(at));
              return null;
            }
            toks.push({ t: "url", v: body, at, end: close + 1 });
            i = close + 1;
            continue;
          }
        }
        toks.push({ t: "function", v, at, end: j + 1 });
        i = j + 1;
      } else {
        toks.push({ t: "ident", v, at, end: j });
        i = j;
      }
    } else if (c === "@" && startsIdent(i + 1)) {
      const j = name(i + 1);
      toks.push({ t: "at", v: css.slice(i + 1, j), at, end: j });
      i = j;
    } else if (c === "#" && isName(css[i + 1] ?? "")) {
      const j = name(i + 1);
      toks.push({ t: "hash", v: css.slice(i + 1, j), at, end: j });
      i = j;
    } else if (css.startsWith("<!--", i)) {
      toks.push({ t: "cdo", v: "<!--", at, end: i + 4 });
      i += 4;
    } else if (css.startsWith("-->", i)) {
      toks.push({ t: "cdc", v: "-->", at, end: i + 3 });
      i += 3;
    } else if (":;,()[]{}".includes(c)) {
      toks.push({ t: c as ":", v: c, at, end: i + 1 });
      i++;
    } else {
      toks.push({ t: "delim", v: c, at, end: i + 1 });
      i++;
    }
  }
  return toks;
}

type CssCtx = { problems: Problems; where: (at: number) => string };

const significant = (x: Tok | undefined) => x !== undefined && x.t !== "ws" && x.t !== "comment";
// For each token, the nearest significant token after it and before it,
// worked out once, so a run of whitespace and comments is checked in linear
// time (a scan from each one was quadratic: 20 KB of `/**/` took 110 ms).
function sigNeighbours(toks: Tok[]): { next: (Tok | undefined)[]; prev: (Tok | undefined)[] } {
  const next: (Tok | undefined)[] = new Array(toks.length);
  const prev: (Tok | undefined)[] = new Array(toks.length);
  let seen: Tok | undefined;
  for (let j = toks.length - 1; j >= 0; j--) {
    next[j] = seen;
    if (significant(toks[j])) seen = toks[j];
  }
  seen = undefined;
  for (let j = 0; j < toks.length; j++) {
    prev[j] = seen;
    if (significant(toks[j])) seen = toks[j];
  }
  return { next, prev };
}

// Type selectors may name only what a card can hold, and :host (the card's
// own box in the shadow root).
const SELECTOR_TYPES = CARD_ELEMENTS;
// Pseudo-class functions whose argument is a selector list; :nth-child() and
// :nth-last-child() take one after `of`; :host() takes one.
const SELECTOR_FUNCTIONS = new Set(["is", "where", "not", "matches", "any", "host"]);
const NTH_FUNCTIONS = new Set(["nth-child", "nth-last-child"]);
// Pseudo-elements and pseudo-classes that reach past the card's own tree
// (::part and ::slotted style other shadow trees and slotted light DOM,
// :host-context matches the app's elements around the card).
const OUTSIDE = new Set(["part", "slotted", "host-context", "has", "picker", "backdrop", "view-transition", "view-transition-group", "view-transition-image-pair", "view-transition-old", "view-transition-new"]);

// A style rule's prelude: only card element types, no `*`, no attribute or
// namespace selectors, nothing that reaches outside the card, and every
// compound selector outside a function needs a type, class or id, or is
// :host (a compound such as `:checked` alone matches like `*`).
function checkSelector(toks: Tok[], ctx: CssCtx) {
  const { problems, where } = ctx;
  const at = toks[0]?.at ?? 0;
  const frames: { selectors: boolean; nth: boolean }[] = [];
  let anchored = false;
  let started = false;
  const endCompound = (k: number) => {
    if (started && !anchored) problems.add("css.selector", "Each part of a selector needs a type, class or id, or :host: a part made only of pseudo-classes, such as `:checked` or `:not(.x)`, matches every element like `*`.", where(toks[k]?.at ?? at));
    anchored = false;
    started = false;
  };
  const comb = (x?: Tok) => x?.t === "," || (x?.t === "delim" && ">+~".includes(x.v));
  const sig = sigNeighbours(toks);
  for (let k = 0; k < toks.length && !problems.full; k++) {
    const tk = toks[k];
    const prev = toks[k - 1];
    if (tk.t === "[") problems.add("css.selector", "Attribute selectors are not allowed in a card.", where(tk.at));
    if (tk.t === "delim" && tk.v === "*") problems.add("css.selector", "The universal selector `*` is not allowed in a card.", where(tk.at));
    if (tk.t === "delim" && tk.v === "|") problems.add("css.selector", "Namespace selectors are not allowed in a card.", where(tk.at));
    if (tk.t === "url" || tk.t === "string" || tk.t === "at" || (tk.t === "function" && tk.v.toLowerCase() === "url")) problems.add("css.selector", "A selector holds no url(), string or at-keyword.", where(tk.at));
    const afterColon = prev?.t === ":";
    if (afterColon && (tk.t === "ident" || tk.t === "function") && OUTSIDE.has(unprefixed(tk.v))) problems.add("css.selector", `:${tk.v} is not allowed in a card: it reaches outside the card's own elements.`, where(tk.at));
    const top = frames[frames.length - 1];
    if (tk.t === "ident" && top?.nth && tk.v.toLowerCase() === "of") {
      top.selectors = true;
      continue;
    }
    const inSelector = top === undefined || top.selectors;
    const isType = tk.t === "ident" && !afterColon && !(prev?.t === "delim" && prev.v === ".");
    if (isType && inSelector && !SELECTOR_TYPES.has(tk.v.toLowerCase())) problems.add("css.selector", `Selectors can name only elements a card can hold; <${tk.v.toLowerCase()}> is not one.`, where(tk.at));
    if (tk.t === "function") {
      const fn = unprefixed(tk.v);
      frames.push({ selectors: inSelector && afterColon && SELECTOR_FUNCTIONS.has(fn), nth: afterColon && NTH_FUNCTIONS.has(fn) });
    } else if (tk.t === "(") frames.push({ selectors: false, nth: false });
    else if (tk.t === ")") frames.pop();
    const depth = frames.length;
    if (depth > 0 && !(tk.t === "function" && depth === 1)) continue;
    if (tk.t === "ws" || tk.t === "comment") {
      const next = sig.next[k];
      if (started && next && !comb(next) && !comb(sig.prev[k])) endCompound(k);
      continue;
    }
    if (comb(tk)) {
      endCompound(k);
      continue;
    }
    started = true;
    const isHost = afterColon && toks[k - 2]?.t !== ":" && (tk.t === "ident" || tk.t === "function") && tk.v.toLowerCase() === "host";
    if (isType || isHost || tk.t === "hash" || (tk.t === "ident" && prev?.t === "delim" && prev.v === ".")) anchored = true;
  }
  endCompound(toks.length - 1);
}

// The properties a card may set. Layout inside the card's own box, text,
// colour, borders and backgrounds; nothing that moves it out of its box
// (position fixed or sticky), animates, changes the pointer or the app.
const PROPERTIES = new Set([
  "color", "background", "background-color", "background-image", "background-size", "background-position", "background-repeat", "opacity",
  "font", "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-variant-numeric", "line-height", "letter-spacing", "word-spacing",
  "text-align", "text-decoration", "text-decoration-color", "text-transform", "text-overflow", "text-wrap", "white-space", "word-break", "overflow-wrap", "hyphens", "vertical-align",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "padding-inline", "padding-block",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "margin-inline", "margin-block",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width", "border-radius", "border-collapse", "border-spacing",
  "outline", "box-shadow", "box-sizing",
  "width", "height", "min-width", "min-height", "max-width", "max-height", "aspect-ratio",
  "display", "overflow", "overflow-x", "overflow-y", "visibility",
  "flex", "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis", "order",
  "gap", "row-gap", "column-gap", "align-items", "align-self", "align-content", "justify-content", "justify-items", "justify-self", "place-items", "place-content",
  "grid-template-columns", "grid-template-rows", "grid-template-areas", "grid-area", "grid-column", "grid-row", "grid-auto-flow", "grid-auto-rows", "grid-auto-columns",
  "object-fit", "object-position", "list-style", "list-style-type", "list-style-position", "table-layout",
  "position", "top", "right", "bottom", "left", "inset", "z-index",
  "-webkit-line-clamp", "-webkit-box-orient", "line-clamp",
  // Only an empty one in a plugin's card: a ::before drawn as a mark.
  "content",
]);
// A rule that styles the card's host (`:host`, alone or in a compound) may
// only set these: how the box looks, never where it sits or how big it is.
// No padding or border width either: they grow the box past its width and
// max-height (the app also clips the host, src/styles/shell.css).
// The host's own margin, offsets, size, display, stacking, overflow or
// shadow would reach outside the box the app gives it, over the app's own
// buttons; its children are clipped by it.
const HOST_PROPERTIES = new Set([
  "color", "background", "background-color", "background-image", "background-size", "background-position", "background-repeat",
  "font", "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-variant-numeric", "line-height", "letter-spacing", "word-spacing",
  "text-align", "text-decoration", "text-decoration-color", "text-transform", "text-wrap", "white-space", "word-break", "overflow-wrap", "hyphens",
  "border-color", "border-radius", "gap", "row-gap", "column-gap",
]);
// position: only these. fixed and sticky place the card's content relative
// to the app's window.
const POSITIONS = new Set(["static", "relative", "absolute"]);
// Functions a value may use. Nothing loads (url() is checked on its own),
// runs or reads outside the card: no expression(), image(), image-set(),
// element(), attr() or env().
const FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "var", "calc", "min", "max", "clamp", "repeat", "minmax", "fit-content", "linear-gradient", "radial-gradient", "repeating-linear-gradient", "color-mix"]);

// One declaration's value tokens (after the colon).
function checkValue(prop: string, toks: Tok[], ctx: CssCtx, at: number): void {
  const { problems, where } = ctx;
  const sig = toks.filter(significant);
  if (!sig.length) return problems.add("css.declaration", `${prop} needs a value.`, where(at));
  if (prop === "content" && !(sig.length === 1 && sig[0].t === "string" && sig[0].v === "")) return problems.add("css.content", 'content may only be "" in a card: words belong in its HTML.', where(at));
  let depth = 0;
  for (let k = 0; k < sig.length; k++) {
    const tk = sig[k];
    if (tk.t === "function") {
      const fn = tk.v.toLowerCase();
      if (fn === "url") {
        // url("/api/files/<id>") with nothing else inside.
        const s = sig[k + 1];
        const close = sig[k + 2];
        if (s?.t === "string" && close?.t === ")" && FILE_SRC.test(s.v)) {
          k += 2;
          continue;
        }
        return problems.add("css.url", "url() in a card may only name a workspace file, as url(/api/files/<file id>).", where(tk.at));
      }
      if (!FUNCTIONS.has(fn)) return problems.add("css.function", `${tk.v}() is not allowed in a card. Allowed: ${[...FUNCTIONS].join(", ")}.`, where(tk.at));
      if (fn === "var") {
        // Only the theme's variables, read as they are: var(--os-<name>).
        const v = sig[k + 1];
        const close = sig[k + 2];
        if (!(v?.t === "ident" && /^--os-[a-z0-9-]{1,60}$/.test(v.v) && close?.t === ")")) return problems.add("css.var", "var() in a card may only read one of the theme's variables, as var(--os-<name>).", where(tk.at));
        k += 2;
        continue;
      }
      depth++;
    } else if (tk.t === "url") {
      if (!FILE_SRC.test(tk.v)) return problems.add("css.url", "url() in a card may only name a workspace file, as url(/api/files/<file id>).", where(tk.at));
    } else if (tk.t === ")") {
      if (--depth < 0) return problems.add("css.braces", "A `)` has no matching `(`.", where(tk.at));
    } else if (tk.t === "ident") {
      if (tk.v.startsWith("--")) return problems.add("css.var", "Custom properties are not allowed in a card; read the theme's with var(--os-<name>).", where(tk.at));
      if (prop === "position" && !POSITIONS.has(tk.v.toLowerCase())) return problems.add("css.position", `position: ${tk.v} is not allowed in a card; use static, relative or absolute.`, where(tk.at));
    } else if (tk.t === "hash" || tk.t === "string" || tk.t === "num" || tk.t === ",") {
      continue;
    } else if (tk.t === "delim" && ["/", "+", "-", "*"].includes(tk.v)) {
      continue;
    } else {
      return problems.add("css.declaration", `\`${tk.v}\` is not allowed in a value in a card (no !important).`, where(tk.at));
    }
  }
  if (depth !== 0) problems.add("css.braces", "A `(` is never closed.", where(at));
}

// A rule's block: `property: value` declarations separated by `;`, each
// property on the allow-list.
function checkDeclarations(toks: Tok[], ctx: CssCtx, host = false): void {
  let decl: Tok[] = [];
  const one = () => {
    const sig = decl.filter(significant);
    const all = decl;
    decl = [];
    if (sig.length === 0) return;
    const [prop, colon] = sig;
    if (prop.t !== "ident" || colon?.t !== ":") return ctx.problems.add("css.declaration", "A rule holds `property: value` declarations separated by `;`.", ctx.where(prop.at));
    const name = prop.v.toLowerCase();
    if (name.startsWith("--")) return ctx.problems.add("css.var", "A card may not set custom properties: the theme's --os-* variables are the app's, and a card only reads them.", ctx.where(prop.at));
    if (!PROPERTIES.has(name)) return ctx.problems.add("css.property", `The property ${prop.v} is not allowed in a card.`, ctx.where(prop.at));
    if (host && !HOST_PROPERTIES.has(name)) return ctx.problems.add("css.host", `The property ${prop.v} is not allowed on :host: the card's box is the app's. Style the card's elements instead.`, ctx.where(prop.at));
    checkValue(name, all.slice(all.indexOf(colon) + 1), ctx, prop.at);
  };
  for (const tk of toks) {
    if (tk.t === ";") one();
    else decl.push(tk);
  }
  one();
}

// The grammar: style rules, and @media, @supports and @container holding
// style rules. Style rule blocks hold declarations only: no nested rules.
function checkCssStructure(toks: Tok[], ctx: CssCtx) {
  const { problems, where } = ctx;
  let k = 0;
  const ruleList = (nested: boolean, depth: number): void => {
    for (;;) {
      if (problems.full) {
        k = toks.length;
        return;
      }
      while (k < toks.length && !significant(toks[k])) k++;
      if (k >= toks.length) {
        if (nested) problems.add("css.braces", "A `{` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
        return;
      }
      const first = toks[k];
      if (first.t === "}") {
        if (!nested) problems.add("css.braces", "A `}` has no matching `{`.", where(first.at));
        k++;
        if (nested) return;
        continue;
      }
      if (first.t === "at") {
        const name = first.v.toLowerCase();
        if (!ALLOWED_AT.has(name)) problems.add("css.at-rule", `@${first.v} is not allowed in a card. At-rules allowed: @media, @supports, @container.`, where(first.at));
        k++;
        const prelude = readPrelude();
        if (prelude === null) return;
        if (toks[k]?.t !== "{") {
          problems.add("css.syntax", `@${first.v} needs a block.`, where(first.at));
          k++;
          continue;
        }
        if (depth >= CSS_MAX_DEPTH) {
          problems.add("css.too-deep", `At-rules can be nested at most ${CSS_MAX_DEPTH} levels deep.`, where(first.at));
          k = toks.length;
          return;
        }
        // The prelude of @media and friends: no url(), no functions that load.
        for (const p of prelude) if (p.t === "url" || (p.t === "function" && p.v.toLowerCase() === "url")) problems.add("css.url", "url() is not allowed in an at-rule.", where(p.at));
        k++;
        ruleList(true, depth + 1);
        continue;
      }
      const start = k;
      const prelude = readPrelude();
      if (prelude === null) return;
      if (toks[k]?.t !== "{") {
        problems.add("css.syntax", "Expected a selector followed by `{`; declarations go inside a rule.", where(toks[start].at));
        k++;
        continue;
      }
      if (prelude.filter(significant).length === 0) problems.add("css.selector", "A rule needs a selector.", where(toks[start].at));
      else checkSelector(trim(prelude), ctx);
      const sig = prelude.filter(significant);
      const host = sig.some((tk, i) => i > 0 && sig[i - 1].t === ":" && (tk.t === "ident" || tk.t === "function") && tk.v.toLowerCase() === "host");
      k++;
      const block = declarations();
      if (block) checkDeclarations(block, ctx, host);
    }
  };
  const trim = (p: Tok[]) => {
    let a = 0;
    let b = p.length;
    while (a < b && !significant(p[a])) a++;
    while (b > a && !significant(p[b - 1])) b--;
    return p.slice(a, b);
  };
  // Reads to the next top-level `{` or `;` and returns the tokens before it.
  const readPrelude = (): Tok[] | null => {
    const out: Tok[] = [];
    const open: string[] = [];
    while (k < toks.length) {
      const tk = toks[k];
      if (open.length === 0 && (tk.t === "{" || tk.t === ";" || tk.t === "}")) return out;
      if (tk.t === "(" || tk.t === "function") open.push(")");
      else if (tk.t === "[") open.push("]");
      else if (tk.t === ")" || tk.t === "]") {
        if (open.pop() !== tk.t) {
          problems.add("css.braces", `A \`${tk.t}\` has no matching opening bracket.`, where(tk.at));
          return null;
        }
      } else if (tk.t === "{" || tk.t === "}") {
        problems.add("css.braces", "Braces cannot stand inside brackets.", where(tk.at));
        return null;
      }
      out.push(tk);
      k++;
    }
    if (open.length > 0) problems.add("css.braces", "A `(` or `[` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
    else problems.add("css.braces", "The stylesheet ends inside a rule.", where(toks[toks.length - 1]?.at ?? 0));
    return null;
  };
  // A rule's block, up to its `}`: its tokens, or null when it is broken.
  const declarations = (): Tok[] | null => {
    const open: string[] = [];
    const out: Tok[] = [];
    while (k < toks.length) {
      const tk = toks[k];
      if (tk.t === "(" || tk.t === "function") open.push(")");
      else if (tk.t === "[") open.push("]");
      else if (tk.t === ")" || tk.t === "]") {
        if (open.pop() !== tk.t) {
          problems.add("css.braces", `A \`${tk.t}\` has no matching opening bracket.`, where(tk.at));
          k = toks.length;
          return null;
        }
      } else if (tk.t === "{") {
        problems.add("css.syntax", "Nested rules and blocks inside a declaration are not allowed.", where(tk.at));
        k = toks.length;
        return null;
      } else if (tk.t === "}") {
        if (open.length > 0) {
          problems.add("css.braces", "A `(` or `[` is never closed.", where(tk.at));
          k = toks.length;
          return null;
        }
        k++;
        return out;
      }
      out.push(tk);
      k++;
    }
    problems.add("css.braces", "A `{` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
    return null;
  };
  ruleList(false, 0);
}

function checkCss(css: string, problems: Problems, where: (at: number) => string): void {
  const before = problems.list.length;
  for (const [needle, message] of [
    ["\\", "Backslash escapes are not allowed in a card's CSS."],
    ["</", "`</` is not allowed in a card's CSS."],
    ["<!--", "`<!--` is not allowed in a card's CSS."],
    ["-->", "`-->` is not allowed in a card's CSS."],
  ] as const) {
    const at = css.indexOf(needle);
    if (at >= 0) problems.add("css.syntax", message, where(at));
  }
  if (problems.list.length > before) return;
  const toks = tokenizeCss(css, problems, where);
  if (!toks) return;
  checkCssStructure(toks, { problems, where });
}

// The card the plugin returned, `{ html }` (its styles in <style> elements),
// checked: the kernel's own serialization of its markup and its CSS apart,
// or the problems.
export function sanitizeCard(html: unknown): CardResult {
  const problems = new Problems();
  if (typeof html !== "string") {
    problems.add("card.html", "A card is { html }: text.", "html");
    return { ok: false, problems: problems.list };
  }
  if (new TextEncoder().encode(html).length > CARD_LIMITS.bytes) {
    problems.add("card.too-large", `A card can be at most ${CARD_LIMITS.bytes / 1024} KB of HTML, its styles included.`, "html");
    return { ok: false, problems: problems.list };
  }
  const src = html.replace(/\r\n?/g, "\n");
  const where = locator(src);
  if (CONTROL.test(src)) {
    problems.add("card.text", "The card holds a control character.", where(src.search(CONTROL)));
    return { ok: false, problems: problems.list };
  }
  if (BIDI.test(src)) {
    problems.add("card.text", "The card holds a bidi embedding, override or isolate character (U+202A to U+202E, U+2066 to U+2069).", where(src.search(BIDI)));
    return { ok: false, problems: problems.list };
  }
  const ctx: Ctx = { problems, where, styles: [] };
  const tree = parseFragment(src, ctx);
  // Each <style> element's text is checked on its own, with positions in
  // the card's HTML, and the CSS is the texts in order.
  for (const s of ctx.styles) {
    if (problems.full) break;
    checkCss(s.text, problems, (at) => where(s.at + at));
  }
  if (problems.list.length > 0) return { ok: false, problems: problems.list };
  return { ok: true, html: serialize(tree.children), nodes: toNodes(tree.children), css: ctx.styles.map((s) => s.text.trim()).filter(Boolean).join("\n") };
}

// A design kit's stylesheet. How it should look is guidance, for whoever
// writes and reviews it (docs/playbooks/change-the-design.md); the kernel
// checks only that it loads nothing from elsewhere, closes what it opens, and
// can't end the <style> element it is put in.
export const KIT_BYTES = 200 * 1024;
const LOADS = new Set(["image", "image-set", "src", "cross-fade", "element"]);
export function kitCssProblems(text: string): CardProblem[] {
  const problems = new Problems();
  const css = text.replace(/\r\n/g, "\n");
  if (new TextEncoder().encode(css).length > KIT_BYTES) problems.add("kit.too-large", `A kit's stylesheet can be at most ${KIT_BYTES / 1024} KB.`, "kit.css");
  if (problems.list.length) return problems.list;
  const where = locator(css);
  // A lone carriage return or a form feed ends a string in a browser, unseen.
  if (CONTROL.test(css) || BIDI.test(css)) problems.add("css.syntax", "The stylesheet holds a control or bidi character.", "kit.css");
  if (css.includes("\\")) problems.add("css.syntax", "A backslash escape can hide an address: write the character itself.", where(css.indexOf("\\")));
  if (css.includes("</")) problems.add("css.syntax", "`</` is not allowed in a stylesheet.", where(css.indexOf("</")));
  const toks = problems.list.length ? null : tokenizeCss(css, problems, where);
  const open: string[] = [];
  const file = () => "A stylesheet loads only files of this workspace, as url(/api/files/<file id>).";
  (toks ?? []).filter(significant).forEach((tk, k, sig) => {
    if (tk.t === "at" && tk.v.toLowerCase() === "import") problems.add("css.url", file(), where(tk.at));
    if (tk.t === "url" && !FILE_SRC.test(tk.v)) problems.add("css.url", file(), where(tk.at));
    if (tk.t === "function") {
      const fn = unprefixed(tk.v);
      const arg = sig[k + 1];
      if (LOADS.has(fn) || (fn === "url" && !(arg?.t === "string" && FILE_SRC.test(arg.v)))) problems.add("css.url", file(), where(tk.at));
    }
    if (tk.t === "{" || tk.t === "[" || tk.t === "(" || tk.t === "function") open.push(tk.t === "{" ? "}" : tk.t === "[" ? "]" : ")");
    else if ((tk.t === "}" || tk.t === "]" || tk.t === ")") && open.pop() !== tk.t) problems.add("css.braces", `A \`${tk.t}\` has nothing to close.`, where(tk.at));
  });
  if (open.length) problems.add("css.braces", "Something is never closed.", "kit.css");
  return problems.list;
}
