// The kernel's page sanitizer and serializer for public pages (issue #75,
// docs/public.md section 5).
//
// A plugin supplies a body fragment, an optional title and description and an
// optional stylesheet. checkPage either refuses with a list of problems (it
// never strips) or returns the kernel's own serialization: the canonical
// fragment and stylesheet, the document the kernel will serve, every link
// classified by its resolved URL, and the asset ids and form ids the page
// uses. No store, routes or stubs live here (issues #76 and #77).
//
// The parser is a strict hand-written tokenizer, not HTMLRewriter. HTMLRewriter
// reports comments and doctypes, but it does not report a stray end tag (in
// `</div><p>x</p>` the `</div>` produces no event), it names the wrong end tag
// for misnested markup (`<b><i>x</b></i>` gives "end b" twice and nothing for
// `</i>`), and it hands over text and attribute values with their character
// references undecoded. Refusing those needs a tokenizer of our own anyway;
// scripts/page-sanitizer.test.ts pins that behaviour in workerd.
//
// The grammar has no error recovery. Anything a browser would repair (an
// unclosed element, a stray or misnested end tag, a `<p>` closed early by a
// block element, a table cell outside a row) is refused, so the tree the
// kernel builds is the tree a browser builds from the kernel's output.

export type PageInput = { html: unknown; title?: unknown; description?: unknown; css?: unknown };
export type PageOptions = {
  // The deploy's PUBLIC_ORIGIN, such as https://example.com.
  publicOrigin: string;
  // The page's own path, such as /holidays-landingpage. Relative links
  // resolve against it.
  path: string;
  // HTML email (docs/store.md section 6), not a page: inline `style`
  // attributes (a declaration list, checked below), the old email
  // attributes (bgcolor, align, cellpadding and so on) and <font color>.
  // Served images point at `assetOrigin` + /_os/a/<id>, an absolute URL, as
  // a mail app has no page to resolve against. Pages never set this.
  email?: { assetOrigin: string };
};
export type PageProblem = { code: string; message: string; where: string };
export type PageLink =
  | { kind: "same-site"; path: string }
  | { kind: "off-site"; url: string; host: string }
  | { kind: "mailto"; url: string }
  | { kind: "tel"; url: string };
export type PageOk = {
  ok: true;
  // Canonical input: checking these again gives the same output, byte for byte.
  fragment: string;
  css: string;
  title: string;
  description: string | null;
  // What the kernel serves: the whole document, and the text of its one
  // <style> element with the CSP source for it ('sha256-...').
  document: string;
  // The served fragment alone (images as their public URLs).
  body: string;
  style: string;
  styleHash: string;
  links: PageLink[];
  offSiteHosts: string[];
  assets: string[];
  forms: string[];
};
export type PageResult = PageOk | { ok: false; problems: PageProblem[] };

export const PAGE_LIMITS = {
  fragmentBytes: 200 * 1024,
  elements: 5000,
  depth: 64,
  cssBytes: 50 * 1024,
  titleChars: 200,
  descriptionChars: 500,
  problems: 50,
  // Distinct links, images and forms on one page (security review of #94).
  // The sign-off lists each one, and the kernel looks each up in the store,
  // so a page cannot ask for an unbounded number of lookups.
  links: 200,
  images: 50,
  forms: 10,
};

export const ASSET_PATH = "/_os/a/";
const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FORM_ID = /^[a-z][a-z0-9-]{0,39}$/; // as the manifest schema (contract 0.2)
const NAME_TOKEN = /^[A-Za-z0-9_-]+$/;

// --- The allowlist -----------------------------------------------------------

const VOID = new Set(["br", "hr", "img"]);
// Phrasing content: the only children allowed inside a phrasing-only parent.
const PHRASING = new Set(["a", "strong", "em", "b", "i", "u", "s", "small", "mark", "sub", "sup", "abbr", "q", "cite", "code", "br", "img", "span", "time"]);
// Elements whose content must be phrasing. `a` is not here: it takes the
// content model of its parent, as in HTML.
const PHRASING_ONLY = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "summary", ...[...PHRASING].filter((t) => t !== "a")]);
const FLOW = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "hr", "blockquote", "pre", "ul", "ol", "dl", "figure", "table",
  "section", "article", "header", "footer", "nav", "main", "aside", "div", "details", "address", "os-form",
]);
const STRUCTURAL = new Set(["li", "dt", "dd", "figcaption", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "summary"]);
export const ALLOWED_ELEMENTS = new Set([...PHRASING, ...FLOW, ...STRUCTURAL]);
// HTML email adds these elements (PageOptions.email), all text-level: in
// email mode they count as phrasing and hold only phrasing.
const EMAIL_ELEMENTS = new Set(["font"]);
const isPhrasing = (tag: string, ctx: Ctx) => PHRASING.has(tag) || (ctx.email && EMAIL_ELEMENTS.has(tag));
const isPhrasingOnly = (tag: string, ctx: Ctx) => PHRASING_ONLY.has(tag) || (ctx.email && EMAIL_ELEMENTS.has(tag));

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
// HTML email adds these (PageOptions.email). Values are checked in
// attributeValue: colours, numbers, keywords, and `style` as a declaration
// list (checkStyleAttribute).
const EMAIL_GLOBAL_ATTRS = new Set(["style", "align"]);
const EMAIL_ATTRS: Record<string, string[]> = {
  table: ["bgcolor", "border", "cellpadding", "cellspacing", "width", "height"],
  tr: ["bgcolor", "valign"],
  td: ["bgcolor", "valign", "width", "height"],
  th: ["bgcolor", "valign", "width", "height"],
  img: ["border"],
  font: ["color"],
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
  trade: "\u2122", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013", lsquo: "\u2018", rsquo: "\u2019",
  ldquo: "\u201c", rdquo: "\u201d", bull: "\u2022", euro: "\u20ac",
  sol: "/", bsol: "\\", colon: ":", Tab: "\t", NewLine: "\n",
  period: ".", comma: ",", excl: "!", num: "#", lpar: "(", rpar: ")", percnt: "%", ast: "*", plus: "+",
  equals: "=", quest: "?", commat: "@", dollar: "$", larr: "\u2190", rarr: "\u2192", uarr: "\u2191", darr: "\u2193", check: "\u2713",
};

// --- Problems ----------------------------------------------------------------

class Problems {
  list: PageProblem[] = [];
  add(code: string, message: string, where: string) {
    if (this.list.length < PAGE_LIMITS.problems) this.list.push({ code, message, where });
  }
  get full() {
    return this.list.length >= PAGE_LIMITS.problems;
  }
}

// Line starts are found once; each problem's position is a binary search, so
// many problems in a large input stay linear (review of #75).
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

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

// --- Character references -----------------------------------------------------

// Decodes `&...;` in text or an attribute value. Returns null and reports a
// problem for anything that is not exactly a known reference. A bare `&`
// followed by something that cannot start a reference (a space, `&`, `<`)
// stays as text, as browsers read it.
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
      problems.add("page.entity", "A character reference must be `&name;`, `&#123;` or `&#x7b;` with its semicolon. Write a bare `&` as `&amp;`, also inside link URLs such as `?a=1&amp;b=2`.", where(base + i));
      ok = false;
      i++;
      continue;
    }
    const ref = m[1];
    let ch: string | undefined;
    if (ref[0] === "#") {
      const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      const allowed = n === 9 || n === 10 || (n >= 0x20 && n < 0x7f) || (n > 0x9f && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff));
      if (allowed) ch = String.fromCodePoint(n);
      else {
        problems.add("page.entity", `The character reference &${ref}; is a control character, a surrogate or out of range.`, where(base + i));
        ok = false;
      }
    } else if (Object.hasOwn(NAMED, ref)) ch = NAMED[ref];
    else {
      problems.add("page.entity", `Unknown character reference &${ref};. Write the character itself, or a numeric reference such as &#x2014;.`, where(base + i));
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

// Values kept on the tree after the attribute checks.
type Ctx = {
  problems: Problems;
  where: (offset: number) => string;
  base: URL;
  origin: string;
  links: PageLink[];
  linkKeys: Set<string>;
  assets: string[];
  forms: string[];
  email: boolean;
};

const ATTR_VALUE_ONLY_NAME = /^[a-z][a-z0-9-]*$/;
const MAX_ATTRIBUTES = 16;
// Sticky expressions, matched at an index without copying the input.
const TAG_OPEN = /<(\/?)([A-Za-z][A-Za-z0-9-]*)/y;
const END_TAG_REST = /[\t\n\f ]*>/y;
const SPACE = /[\t\n\f ]*/y;
const ATTRIBUTE = /([A-Za-z][A-Za-z0-9-]*)(?:[\t\n\f ]*=[\t\n\f ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f "'=<>`]+)))?/y;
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
      problems.add("page.nesting", `Text cannot stand directly inside <${parent.tag}>; a browser would move it.`, where(at));
      return;
    }
    if (parent.tag === "os-form") {
      problems.add("page.nesting", "<os-form> must be empty: the kernel writes the form.", where(at));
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
      problems.add("page.comment", "Comments are not allowed in page HTML.", where(at));
      const end = src.indexOf("-->", i + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (/^<!doctype/i.test(rest)) {
      problems.add("page.doctype", "A doctype is not allowed: the kernel writes the document around the fragment.", where(at));
      const end = src.indexOf(">", i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (rest.startsWith("<!") || rest.startsWith("<?")) {
      problems.add("page.markup", "Markup declarations, CDATA sections and processing instructions are not allowed.", where(at));
      const end = src.indexOf(">", i);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const tag = matchAt(TAG_OPEN, src, i);
    if (!tag) {
      problems.add("page.markup", "A `<` that does not start a tag must be written `&lt;`.", where(at));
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
        problems.add("page.markup", `The end tag </${name}> is malformed: it takes no attributes and ends with \`>\`.`, where(at));
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        continue;
      }
      i += m[0].length;
      const top = stack[stack.length - 1];
      if (VOID.has(name)) {
        problems.add("page.markup", `<${name}> has no end tag.`, where(at));
      } else if (top.tag !== name) {
        let open = stack.length - 1;
        while (open > 0 && stack[open].tag !== name) open--;
        if (open <= 0) problems.add("page.mismatch", `</${name}> has no matching open <${name}>.`, where(at));
        else {
          problems.add("page.mismatch", `</${name}> closes <${name}> while <${top.tag}> (opened at ${where(top.at)}) is still open. Close elements in order.`, where(at));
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
      // More attributes than any element allows means a duplicate or an
      // unknown one; refuse here instead of collecting them all.
      if (problems.full || attrs.length > MAX_ATTRIBUTES) {
        if (!problems.full) problems.add("page.attribute", `<${name}> has more attributes than any element allows.`, where(at));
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
        problems.add("page.markup", `The start tag <${name}> is not closed with \`>\`.`, where(at));
        bad = true;
        break;
      }
      const a = matchAt(ATTRIBUTE, src, i);
      // Each attribute follows whitespace: `<p a="1"b="2">` and `<p"x">` are refused.
      if (!a || ws === "") {
        problems.add("page.markup", `The start tag <${name}> is malformed: attributes are \`name="value"\`, separated by spaces.`, where(i));
        bad = true;
        const end = src.indexOf(">", i);
        i = end < 0 ? src.length : end + 1;
        break;
      }
      attrs.push([a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "", i]);
      i += a[0].length;
    }
    if (bad) continue;
    if (++elements > PAGE_LIMITS.elements) {
      problems.add("page.too-many-elements", `A page can have at most ${PAGE_LIMITS.elements} elements.`, where(at));
      break;
    }
    const parent = stack[stack.length - 1];
    const el: El = { tag: name, attrs: [], children: [], at };
    let allowed = ALLOWED_ELEMENTS.has(name) || (ctx.email && EMAIL_ELEMENTS.has(name));
    if (!allowed) problems.add("page.element", `<${name}> is not allowed on a public page.`, where(at));
    if (selfClosing && !VOID.has(name)) {
      problems.add("page.markup", `<${name}/> is not allowed: only <br>, <hr> and <img> may end with \`/>\`. Close it with </${name}>.`, where(at));
    }
    if (allowed) checkPlacement(name, stack, ctx, at);
    checkAttributes(el, attrs, ctx);
    parent.children.push(el);
    if (!VOID.has(name) && !selfClosing) {
      if (stack.length > PAGE_LIMITS.depth) {
        problems.add("page.too-deep", `Elements can be nested at most ${PAGE_LIMITS.depth} levels deep.`, where(at));
        break;
      }
      stack.push(el);
      if (name === "pre") afterPre = true;
    }
  }
  flushText();
  for (let k = stack.length - 1; k > 0; k--) problems.add("page.unclosed", `<${stack[k].tag}> is never closed.`, where(stack[k].at));
  return root;
}

function checkPlacement(name: string, stack: El[], ctx: Ctx, at: number) {
  const { problems, where } = ctx;
  const parent = stack[stack.length - 1];
  const only = ONLY_CHILDREN[parent.tag];
  if (only && !only.includes(name)) {
    if (parent.tag === "table" && name === "tr") {
      problems.add("page.nesting", "A <tr> cannot stand directly inside <table>: wrap the rows in <tbody> (or <thead> and <tfoot>).", where(at));
      return;
    }
    problems.add("page.nesting", `<${parent.tag}> can contain only ${only.map((t) => `<${t}>`).join(", ")}; a browser would move <${name}>.`, where(at));
    return;
  }
  const parents = PARENTS[name];
  if (parents && !parents.includes(parent.tag)) {
    problems.add("page.nesting", `<${name}> must be directly inside ${parents.map((t) => `<${t}>`).join(" or ")}.`, where(at));
    return;
  }
  if (parent.tag === "os-form") {
    problems.add("page.nesting", "<os-form> must be empty: the kernel writes the form.", where(at));
    return;
  }
  const phrasingOnly = stack.find((e) => isPhrasingOnly(e.tag, ctx));
  if (phrasingOnly && !isPhrasing(name, ctx)) {
    problems.add("page.nesting", `<${name}> cannot be inside <${phrasingOnly.tag}>: a browser would end the <${phrasingOnly.tag}> early. Only text-level elements go there.`, where(at));
    return;
  }
  if (name === "a" && stack.some((e) => e.tag === "a")) problems.add("page.nesting", "A link cannot be inside another link.", where(at));
  if (name === "os-form" && stack.some((e) => e.tag === "a")) problems.add("page.nesting", "<os-form> cannot be inside a link.", where(at));
}

function checkAttributes(el: El, attrs: [string, string, number][], ctx: Ctx) {
  const { problems, where } = ctx;
  const seen = new Set<string>();
  const allowedHere = (n: string) =>
    el.tag === "os-form"
      ? n === "ref"
      : GLOBAL_ATTRS.has(n) || (ELEMENT_ATTRS[el.tag] ?? []).includes(n) || (ctx.email && (EMAIL_GLOBAL_ATTRS.has(n) || (EMAIL_ATTRS[el.tag] ?? []).includes(n)));
  for (const [name, raw, at] of attrs) {
    if (problems.full) return;
    if (seen.has(name)) {
      problems.add("page.attribute", `The attribute ${name} appears twice on <${el.tag}>.`, where(at));
      continue;
    }
    seen.add(name);
    if (!ATTR_VALUE_ONLY_NAME.test(name) || !allowedHere(name)) {
      problems.add("page.attribute", `The attribute ${name} is not allowed on <${el.tag}>.`, where(at));
      continue;
    }
    const value = decode(raw, problems, where, at);
    if (value === null) continue;
    if (CONTROL.test(value.replace(/[\t\n]/g, ""))) {
      problems.add("page.attribute", `The attribute ${name} holds a control character.`, where(at));
      continue;
    }
    const v = attributeValue(el, name, value, ctx, at);
    if (v !== null) el.attrs.push([name, v]);
  }
  if (el.tag === "img" && !seen.has("src")) problems.add("page.attribute", "<img> needs src=\"asset:<assetId>\".", where(el.at));
  if (el.tag === "os-form" && !seen.has("ref")) problems.add("page.attribute", "<os-form> needs ref=\"<formId>\".", where(el.at));
}

function attributeValue(el: El, name: string, value: string, ctx: Ctx, at: number): string | null {
  const { problems, where } = ctx;
  switch (name) {
    case "class": {
      const tokens = value.split(/[\t\n\f ]+/).filter(Boolean);
      if (tokens.length === 0 || !tokens.every((t) => NAME_TOKEN.test(t))) {
        problems.add("page.class", "A class is letters, digits, `-` and `_`, separated by spaces.", where(at));
        return null;
      }
      if (tokens.some((t) => t.toLowerCase().startsWith("os-"))) {
        problems.add("page.class", "Classes starting with `os-` are reserved for the kernel.", where(at));
        return null;
      }
      return tokens.join(" ");
    }
    case "id":
      if (!NAME_TOKEN.test(value)) {
        problems.add("page.id", "An id is letters, digits, `-` and `_`.", where(at));
        return null;
      }
      if (value.toLowerCase().startsWith("os-")) {
        problems.add("page.id", "Ids starting with `os-` are reserved for the kernel.", where(at));
        return null;
      }
      return value;
    case "open":
      if (value !== "" && value.toLowerCase() !== "open") {
        problems.add("page.attribute", "open takes no value.", where(at));
        return null;
      }
      return "";
    case "ref":
      if (!FORM_ID.test(value)) {
        problems.add("page.form", "ref must be a form id: a lowercase letter, then lowercase letters, digits and `-`, at most 40 characters.", where(at));
        return null;
      }
      if (!ctx.forms.includes(value)) ctx.forms.push(value);
      return value;
    case "src": {
      const m = /^asset:(.*)$/.exec(value);
      if (!m || !ASSET_ID.test(m[1])) {
        problems.add("page.src", "An image's src must be asset:<assetId> of an uploaded image. Outside images are not allowed.", where(at));
        return null;
      }
      if (!ctx.assets.includes(m[1])) ctx.assets.push(m[1]);
      return value;
    }
    case "href":
      return resolveHref(value, ctx, at);
    case "style":
      return checkStyleAttribute(value, el.tag, problems, () => where(at)) ? value : null;
    case "bgcolor":
    case "color":
      if (!COLOUR.test(value)) {
        problems.add("email.attribute", `${name} must be a colour: #rgb, #rrggbb or a colour name.`, where(at));
        return null;
      }
      return value;
    case "width":
    case "height":
      if (ctx.email && !/^[0-9]{1,4}%?$/.test(value)) {
        problems.add("email.attribute", `${name} must be a number of pixels or a percentage, such as 600 or 100%.`, where(at));
        return null;
      }
      return value;
    case "border":
    case "cellpadding":
    case "cellspacing":
      if (!/^[0-9]{1,3}$/.test(value)) {
        problems.add("email.attribute", `${name} must be a whole number.`, where(at));
        return null;
      }
      return value;
    case "align":
    case "valign": {
      const words = name === "align" ? ["left", "center", "right", "justify"] : ["top", "middle", "bottom", "baseline"];
      if (!words.includes(value.toLowerCase())) {
        problems.add("email.attribute", `${name} must be one of ${words.join(", ")}.`, where(at));
        return null;
      }
      return value.toLowerCase();
    }
    default:
      return value;
  }
}

const COLOUR = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|[A-Za-z]{3,20})$/;

// Classifies a link by its resolved URL (the WHATWG URL parser, which is what
// browsers use) and returns what the kernel writes in its place.
function resolveHref(value: string, ctx: Ctx, at: number): string | null {
  const { problems, where } = ctx;
  let url: URL;
  try {
    url = new URL(value, ctx.base);
  } catch {
    problems.add("page.href", "The link is not a valid URL.", where(at));
    return null;
  }
  const add = (link: PageLink) => {
    const key = JSON.stringify(link);
    if (!ctx.linkKeys.has(key)) {
      ctx.linkKeys.add(key);
      ctx.links.push(link);
    }
  };
  if (url.protocol === "mailto:" || url.protocol === "tel:") {
    add({ kind: url.protocol === "mailto:" ? "mailto" : "tel", url: url.href });
    return url.href;
  }
  if (url.protocol !== "https:") {
    problems.add("page.href", `Links may use https:, mailto: or tel: only; this one resolves to ${url.protocol}.`, where(at));
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    problems.add("page.href", `A link cannot carry a username or password; this one resolves to host ${url.hostname}.`, where(at));
    return null;
  }
  if (url.origin === ctx.origin) {
    const path = url.pathname + url.search + url.hash;
    // Served as a path, which must resolve back to the same URL from any page
    // (a path starting with `//` would name another host).
    let again: string | undefined;
    try {
      again = new URL(path, ctx.origin + "/").href;
    } catch {}
    if (again !== url.href || !path.startsWith("/") || path.startsWith("//")) {
      problems.add("page.href", `The link resolves to ${url.href}, whose path cannot be written safely. Remove the empty path segment.`, where(at));
      return null;
    }
    add({ kind: "same-site", path });
    return path;
  }
  add({ kind: "off-site", url: url.href, host: url.host });
  return url.href;
}

// --- The serializer -------------------------------------------------------------

export const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

// The served `src` of each image, /_os/a/<id> on a page or the absolute
// https://<origin>/_os/a/<id> in an email, so a preview or the approval
// card can swap it for a signed link (pages.ts, email-html.ts). Only the
// serializer writes an <img src>, so the match is exact.
const IMG_ASSET_SRC = new RegExp(`(<img\\b[^>]*?\\ssrc=")[^"]*?${ASSET_PATH}([0-9a-f-]{36})"`, "g");
export const imageSrcIds = (doc: string): string[] => [...new Set([...doc.matchAll(IMG_ASSET_SRC)].map((m) => m[2]))];
export const swapImageSrcs = (doc: string, links: Map<string, string>): string => doc.replace(IMG_ASSET_SRC, (_m, head: string, id: string) => `${head}${escAttr(links.get(id)!)}"`);

// `served` writes what the public gets: images as /_os/a/<id> and off-site
// links with rel="noopener noreferrer". Without it, the canonical fragment in
// the plugin's own vocabulary, which checks back to itself.
function serialize(nodes: Node[], served: boolean, origin: string, assetBase = ASSET_PATH): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") {
      out += escText(n);
      continue;
    }
    out += `<${n.tag}`;
    for (const [name, value] of n.attrs) {
      const v = served && name === "src" ? assetBase + value.slice("asset:".length) : value;
      out += name === "open" ? " open" : ` ${name}="${escAttr(v)}"`;
    }
    if (served && n.tag === "a") {
      const href = n.attrs.find(([k]) => k === "href")?.[1];
      if (href !== undefined && /^https:/.test(href) && new URL(href).origin !== origin) out += ` rel="noopener noreferrer"`;
    }
    out += ">";
    if (VOID.has(n.tag)) continue;
    if (n.tag === "pre" && typeof n.children[0] === "string" && n.children[0].startsWith("\n")) out += "\n";
    out += serialize(n.children, served, origin, assetBase);
    out += `</${n.tag}>`;
  }
  return out;
}

// --- CSS -------------------------------------------------------------------------

type Tok =
  | { t: "ident" | "function" | "at" | "hash" | "string" | "url" | "delim"; v: string; at: number; end: number }
  | { t: "ws" | "num" | ":" | ";" | "," | "(" | ")" | "[" | "]" | "{" | "}" | "comment" | "cdo" | "cdc"; v: string; at: number; end: number };

const LOADERS = new Set(["url", "src", "image-set", "image", "cross-fade", "element", "expression"]);
const FORM_TYPES = new Set(["form", "input", "label", "button", "select", "textarea"]);
const ALLOWED_AT = new Set(["media", "supports", "container", "keyframes"]);
// Nesting of at-rule blocks; checked before recursing, so deep input is
// refused instead of overflowing the stack.
export const CSS_MAX_DEPTH = 16;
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

type CssCtx = { problems: Problems; where: (at: number) => string; assets: string[]; rewrites: { at: number; end: number; text: string }[] };

const significant = (x: Tok | undefined) => x !== undefined && x.t !== "ws" && x.t !== "comment";
function nextSig(toks: Tok[], k: number): Tok | undefined {
  for (let j = k + 1; j < toks.length; j++) if (significant(toks[j])) return toks[j];
  return undefined;
}
function prevSig(toks: Tok[], k: number): Tok | undefined {
  for (let j = k - 1; j >= 0; j--) if (significant(toks[j])) return toks[j];
  return undefined;
}

// Every token, anywhere: no resource loads except url(asset:<id>), and no
// custom property in the kernel's `--os-` namespace.
function checkLoads(toks: Tok[], ctx: CssCtx) {
  for (let k = 0; k < toks.length && !ctx.problems.full; k++) {
    const tk = toks[k];
    if (tk.t === "cdo" || tk.t === "cdc") ctx.problems.add("css.syntax", "`<!--` and `-->` are not allowed in CSS.", ctx.where(tk.at));
    if ((tk.t === "ident" || tk.t === "function") && tk.v.toLowerCase().startsWith("--os-")) ctx.problems.add("css.reserved", "Custom properties starting with `--os-` are reserved for the kernel.", ctx.where(tk.at));
    if (tk.t === "url") assetUrl(tk.v, tk.at, tk.end, ctx);
    else if (tk.t === "function" && LOADERS.has(unprefixed(tk.v))) {
      if (tk.v.toLowerCase() === "url") {
        // url("asset:<id>") with nothing else inside.
        const s = nextSig(toks, k);
        const sAt = s ? toks.indexOf(s, k + 1) : -1;
        const close = sAt < 0 ? undefined : nextSig(toks, sAt);
        if (s?.t === "string" && close?.t === ")") {
          assetUrl(s.v, tk.at, close.end, ctx);
          continue;
        }
      }
      ctx.problems.add("css.url", `${tk.v}() can load an outside resource and is not allowed. Use url(asset:<assetId>) for an uploaded image.`, ctx.where(tk.at));
    }
  }
}

function assetUrl(value: string, at: number, end: number, ctx: CssCtx) {
  const m = /^asset:(.*)$/.exec(value);
  if (!m || !ASSET_ID.test(m[1])) {
    ctx.problems.add("css.url", "url() may only name an uploaded image, as url(asset:<assetId>).", ctx.where(at));
    return;
  }
  if (!ctx.assets.includes(m[1])) ctx.assets.push(m[1]);
  ctx.rewrites.push({ at, end, text: `url(${ASSET_PATH}${m[1]})` });
}

// Type selectors may name only what a page can hold (manager, 2026-12-04):
// anything else, such as <option> or <fieldset>, can only be in the kernel's
// form markup.
const SELECTOR_TYPES = new Set([...ALLOWED_ELEMENTS, "html", "body"].filter((t) => t !== "os-form"));
// Pseudo-class functions whose argument is a selector list; :nth-child() and
// :nth-last-child() take one after `of`.
const SELECTOR_FUNCTIONS = new Set(["is", "where", "not", "matches", "any"]);
const NTH_FUNCTIONS = new Set(["nth-child", "nth-last-child"]);

// Selector checks for a style rule's prelude (docs/public.md section 5):
// no `os-` names, only page element types, no `*`, no attribute selectors, no
// :has(), and every compound selector outside a function needs a type, class
// or id (or is exactly :root), since a compound such as `:checked` or
// `:not(.x)` matches every element like `*`.
function checkSelector(toks: Tok[], ctx: CssCtx) {
  const { problems, where } = ctx;
  const at = toks[0]?.at ?? 0;
  // One frame per open function or parenthesis: does it hold selectors?
  const frames: { selectors: boolean; nth: boolean }[] = [];
  let anchored = false;
  let rootOnly = true;
  let started = false;
  const endCompound = (k: number) => {
    if (started && !anchored && !rootOnly) problems.add("css.selector", "Each part of a selector needs a type, class or id: a part made only of pseudo-classes, such as `:checked` or `:not(.x)`, matches every element like `*`.", where(toks[k]?.at ?? at));
    anchored = false;
    rootOnly = true;
    started = false;
  };
  const comb = (x?: Tok) => x?.t === "," || (x?.t === "delim" && ">+~".includes(x.v));
  for (let k = 0; k < toks.length && !problems.full; k++) {
    const tk = toks[k];
    const prev = toks[k - 1];
    if (tk.t === "[") problems.add("css.selector", "Attribute selectors are not allowed.", where(tk.at));
    if (tk.t === "delim" && tk.v === "*") problems.add("css.selector", "The universal selector `*` is not allowed.", where(tk.at));
    if (tk.t === "delim" && tk.v === "|") problems.add("css.selector", "Namespace selectors are not allowed.", where(tk.at));
    if (tk.t === "function" && unprefixed(tk.v) === "has") problems.add("css.selector", ":has() is not allowed.", where(tk.at));
    const nameLike = tk.t === "ident" || tk.t === "hash" || tk.t === "function";
    if (nameLike && tk.v.toLowerCase().startsWith("os-")) problems.add("css.selector", "Names starting with `os-` are reserved for the kernel.", where(tk.at));
    const afterColon = prev?.t === ":";
    const top = frames[frames.length - 1];
    if (tk.t === "ident" && top?.nth && tk.v.toLowerCase() === "of") {
      top.selectors = true;
      continue;
    }
    const inSelector = top === undefined || top.selectors;
    const isType = tk.t === "ident" && !afterColon && !(prev?.t === "delim" && prev.v === ".");
    if (isType) {
      const type = tk.v.toLowerCase();
      if (FORM_TYPES.has(type)) problems.add("css.selector", `Selectors cannot name <${type}>: the kernel owns the form.`, where(tk.at));
      else if (inSelector && !SELECTOR_TYPES.has(type)) problems.add("css.selector", `Selectors can name only elements a page can hold; <${type}> is not one.`, where(tk.at));
    }
    if (tk.t === "function") {
      const fn = unprefixed(tk.v);
      frames.push({ selectors: inSelector && afterColon && SELECTOR_FUNCTIONS.has(fn), nth: afterColon && NTH_FUNCTIONS.has(fn) });
    } else if (tk.t === "(") frames.push({ selectors: false, nth: false });
    else if (tk.t === ")") frames.pop();
    const depth = frames.length;
    if (depth > 0 && !(tk.t === "function" && depth === 1)) continue;
    if (tk.t === "ws" || tk.t === "comment") {
      // A space is a descendant combinator unless next to another combinator.
      const next = nextSig(toks, k);
      if (started && next && !comb(next) && !comb(prevSig(toks, k))) endCompound(k);
      continue;
    }
    if (comb(tk)) {
      endCompound(k);
      continue;
    }
    started = true;
    if (isType || tk.t === "hash" || (tk.t === "ident" && prev?.t === "delim" && prev.v === ".")) anchored = true;
    const isRoot = tk.t === "ident" && afterColon && tk.v.toLowerCase() === "root" && toks[k - 2]?.t !== ":";
    if (!(tk.t === ":" || isRoot)) rootOnly = false;
  }
  endCompound(toks.length - 1);
}

function checkKeyframeSelector(toks: Tok[], ctx: CssCtx) {
  for (const tk of toks) {
    if (tk.t === "ws" || tk.t === "comment" || tk.t === ",") continue;
    if (tk.t === "num" && /%$/.test(tk.v)) continue;
    if (tk.t === "ident" && /^(from|to)$/i.test(tk.v)) continue;
    ctx.problems.add("css.syntax", "A keyframe selector is from, to or a percentage.", ctx.where(tk.at));
    return;
  }
}

// The grammar: style rules and the at-rules @media, @supports, @container
// (which hold style rules) and @keyframes (which hold keyframe blocks). Style
// rule blocks hold declarations only: no nested rules.
function checkCssStructure(toks: Tok[], ctx: CssCtx) {
  const { problems, where } = ctx;
  let k = 0;
  const sig = (x: Tok) => x.t !== "ws" && x.t !== "comment";
  // Reads a rule list until `}` (when nested) or the end.
  const ruleList = (nested: boolean, keyframes: boolean, depth: number): void => {
    for (;;) {
      if (problems.full) {
        k = toks.length;
        return;
      }
      while (k < toks.length && !sig(toks[k])) k++;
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
        if (!ALLOWED_AT.has(unprefixed(name)) || (name !== unprefixed(name) && unprefixed(name) !== "keyframes")) {
          problems.add("css.at-rule", `@${first.v} is not allowed. At-rules allowed: @media, @supports, @container, @keyframes.`, where(first.at));
        }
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
        if (unprefixed(name) === "keyframes") {
          const id = prelude.find(significant);
          if (id && (id.t === "ident" || id.t === "string") && id.v.toLowerCase().startsWith("os-")) problems.add("css.reserved", "Keyframes names starting with `os-` are reserved for the kernel.", where(id.at));
        }
        k++;
        ruleList(true, unprefixed(name) === "keyframes", depth + 1);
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
      if (keyframes) checkKeyframeSelector(prelude, ctx);
      else if (prelude.filter(sig).length === 0) problems.add("css.selector", "A rule needs a selector.", where(toks[start].at));
      else checkSelector(trim(prelude), ctx);
      k++;
      declarations();
    }
  };
  const trim = (p: Tok[]) => {
    let a = 0;
    let b = p.length;
    while (a < b && !sig(p[a])) a++;
    while (b > a && !sig(p[b - 1])) b--;
    return p.slice(a, b);
  };
  // Reads to the next top-level `{` or `;` and returns the tokens before it.
  // Parentheses and brackets must balance inside.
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
  const declarations = () => {
    const open: string[] = [];
    while (k < toks.length) {
      const tk = toks[k];
      if (tk.t === "(" || tk.t === "function") open.push(")");
      else if (tk.t === "[") open.push("]");
      else if (tk.t === ")" || tk.t === "]") {
        if (open.pop() !== tk.t) {
          problems.add("css.braces", `A \`${tk.t}\` has no matching opening bracket.`, where(tk.at));
          k = toks.length;
          return;
        }
      } else if (tk.t === "{") {
        problems.add("css.syntax", "Nested rules and blocks inside a declaration are not allowed.", where(tk.at));
        k = toks.length;
        return;
      } else if (tk.t === "}") {
        if (open.length > 0) {
          problems.add("css.braces", "A `(` or `[` is never closed.", where(tk.at));
          k = toks.length;
          return;
        }
        k++;
        return;
      }
      k++;
    }
    problems.add("css.braces", "A `{` is never closed.", where(toks[toks.length - 1]?.at ?? 0));
  };
  ruleList(false, false, 0);
}

function checkCss(css: string, problems: Problems, assets: string[]): { served: string } | null {
  const before = problems.list.length;
  const where = locator(css, "css ");
  if (utf8Length(css) > PAGE_LIMITS.cssBytes) {
    problems.add("css.too-large", `The stylesheet can be at most ${PAGE_LIMITS.cssBytes / 1024} KiB.`, "css");
    return null;
  }
  if (CONTROL.test(css)) {
    problems.add("css.syntax", "The stylesheet holds a control character.", where(css.search(CONTROL)));
    return null;
  }
  for (const [needle, message] of [
    ["\\", "Backslash escapes are not allowed in CSS."],
    ["</", "`</` is not allowed in CSS."],
  ] as const) {
    const at = css.indexOf(needle);
    if (at >= 0) problems.add("css.syntax", message, where(at));
  }
  if (problems.list.length > before) return null;
  const toks = tokenizeCss(css, problems, where);
  if (!toks) return null;
  const ctx: CssCtx = { problems, where, assets, rewrites: [] };
  checkLoads(toks, ctx);
  checkCssStructure(toks, ctx);
  if (problems.list.length > before) return null;
  let served = "";
  let last = 0;
  for (const r of ctx.rewrites.sort((a, b) => a.at - b.at)) {
    served += css.slice(last, r.at) + r.text;
    last = r.end;
  }
  return { served: served + css.slice(last) };
}

// An inline `style` attribute in HTML email (PageOptions.email): a
// declaration list, `property: value; ...`, read with the stylesheet's
// tokenizer and its pre-checks (no control character, no backslash escape,
// no `</`). Nothing in it can load or run anything: no url(), no at-rule,
// no function but the colour ones (so no expression(), image-set(), var()
// or calc()), no braces or brackets, no `!`. Properties come from
// EMAIL_STYLE_PROPERTIES. No negative number: a negative margin could pull
// the kernel's footer, which follows the template, out of sight. Nothing
// that hides text from the approver while a mail app that drops styles
// shows it: no display:none, no zero font-size, height or line-height, no
// height but on table, td, th and img, and line-height at most 100px (or 3
// times the font size). No `font` shorthand, which would set size and line
// height around these checks.
const EMAIL_STYLE_PROPERTIES = new Set([
  "color", "background", "background-color",
  "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration", "text-transform",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width", "border-radius", "border-collapse",
  "width", "max-width", "min-width", "height", "display", "vertical-align",
]);
const STYLE_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla"]);
const HEIGHT_ELEMENTS = new Set(["table", "td", "th", "img"]);
const NUMBER = /^([0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?)([a-zA-Z%]*)$/;

// What a declaration's value may not be, beyond its tokens (above).
function hidingProblem(prop: string, values: Tok[], tag: string): string | null {
  const nums = values.flatMap((t) => (t.t === "num" ? [NUMBER.exec(t.v)] : [])).map((m) => (m ? { n: Number(m[1]), unit: m[2].toLowerCase() } : { n: NaN, unit: "" }));
  if (prop === "display" && values.some((t) => t.t === "ident" && t.v.toLowerCase() === "none")) return "display: none is not allowed in an email: a mail app that drops styles would show what the approver does not see.";
  if (prop === "height" && !HEIGHT_ELEMENTS.has(tag)) return `height is allowed only on table, td, th and img, not on <${tag}>.`;
  if ((prop === "font-size" || prop === "height" || prop === "line-height") && nums.some((x) => !(x.n > 0))) return `${prop}: 0 is not allowed in an email: it hides text from the approver that a mail app may show.`;
  if (prop === "line-height") {
    for (const x of nums) {
      const max = x.unit === "px" ? 100 : x.unit === "%" ? 300 : x.unit === "" || x.unit === "em" || x.unit === "rem" ? 3 : 0;
      if (!(x.n <= max)) return "line-height can be at most 100px, 300% or 3 (em, rem or a plain number) in an email.";
    }
  }
  return null;
}

function checkStyleAttribute(value: string, tag: string, problems: Problems, here: () => string): boolean {
  const before = problems.list.length;
  const refuse = (message: string) => problems.add("email.style", message, here());
  if (value.length > 2000) refuse("A style can be at most 2000 characters.");
  else if (value.includes("\\")) refuse("Backslash escapes are not allowed in a style.");
  else if (value.includes("</")) refuse("`</` is not allowed in a style.");
  if (problems.list.length > before) return false;
  const toks = tokenizeCss(value, problems, here);
  if (!toks) return false;
  // One declaration at a time: property, colon, value.
  let decl: Tok[] = [];
  const declaration = () => {
    const sig = decl.filter(significant);
    decl = [];
    if (sig.length === 0) return;
    const [prop, colon] = sig;
    if (prop.t !== "ident" || colon?.t !== ":" || sig.length < 3) return refuse("A style is a list of `property: value` separated by `;`.");
    if (!EMAIL_STYLE_PROPERTIES.has(prop.v.toLowerCase())) return refuse(`The property ${prop.v} is not allowed in an email style. Allowed: ${[...EMAIL_STYLE_PROPERTIES].join(", ")}.`);
    let depth = 0;
    for (const tk of sig.slice(2)) {
      if (tk.t === "function") {
        const fn = tk.v.toLowerCase();
        if (!STYLE_FUNCTIONS.has(fn)) return refuse(LOADERS.has(unprefixed(fn)) ? `${tk.v}() can load an outside resource and is not allowed in an email.` : `${tk.v}() is not allowed in an email style; only rgb(), rgba(), hsl() and hsla().`);
        depth++;
      } else if (tk.t === ")") {
        if (--depth < 0) return refuse("A `)` has no matching `(`.");
      } else if (tk.t === "num" && tk.v.startsWith("-")) {
        return refuse("Negative values are not allowed in an email style.");
      } else if (tk.t === "url") {
        return refuse("url() can load an outside resource and is not allowed in an email.");
      } else if (tk.t === "ident" || tk.t === "hash" || tk.t === "string" || tk.t === "num" || tk.t === "," || (tk.t === "delim" && tk.v === "/")) {
        continue;
      } else {
        return refuse(`\`${tk.v}\` is not allowed in an email style.`);
      }
    }
    if (depth !== 0) return refuse("A `(` is never closed.");
    const hiding = hidingProblem(prop.v.toLowerCase(), sig.slice(2), tag);
    if (hiding) refuse(hiding);
  };
  for (const tk of toks) {
    if (tk.t === ";") declaration();
    else decl.push(tk);
  }
  declaration();
  return problems.list.length === before;
}

// --- The document ----------------------------------------------------------------

// The kernel's form rules (issue #78, docs/public.md section 5). They style
// only the kernel's own form markup (forms.ts), whose elements (form,
// fieldset, legend, label, input, select, option, textarea, button) plugin
// CSS can never name: those types, the os- prefix, `*`, attribute selectors
// and bare pseudo-classes are refused by the CSS check. As a second layer the
// properties that keep the consent text, its checkbox and the submit button
// readable and usable are pinned here with !important in the first layer,
// which beats an important declaration in the plugin's later layer. Every
// pinned value is a literal (px, a fixed colour): no var(), no em or rem
// (a plugin can set the root font size) and nothing inherited, because a
// plugin can set inheritable properties on the form's ancestors. The consent
// label's own background is pinned with its colour, so the text keeps its
// contrast whatever the plugin paints behind it. Styles on the form's
// ancestors can still hide or cover it (section 4, owner decision 4); the
// rendered preview on the sign-off card is the control for that.
const PIN_TEXT =
  "display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;clip-path:none!important;filter:none!important;position:static!important;" +
  "width:auto!important;height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important;margin:12px 0!important;padding:8px!important;" +
  "color:#1a1a1a!important;-webkit-text-fill-color:#1a1a1a!important;background:#ffffff!important;font-size:16px!important;line-height:22px!important;" +
  "font-family:system-ui,sans-serif!important;font-weight:400!important;font-style:normal!important;letter-spacing:normal!important;word-spacing:normal!important;" +
  "text-indent:0!important;text-transform:none!important;text-shadow:none!important;text-align:start!important;writing-mode:horizontal-tb!important;" +
  "pointer-events:auto!important;cursor:default!important;user-select:text!important;";
const PIN_CONTROL =
  "visibility:visible!important;opacity:1!important;transform:none!important;clip-path:none!important;filter:none!important;position:static!important;pointer-events:auto!important;";
export const OS_FORMS_CSS =
  ".os-form{display:block;margin:16px 0}" +
  ".os-fieldset{border:0;margin:0;padding:0;min-width:0}" +
  ".os-legend{font-weight:600;padding:0;margin:0 0 8px}" +
  ".os-label{display:block;margin:12px 0 4px}" +
  ".os-input{display:block;width:100%;max-width:480px;font:inherit;padding:6px}" +
  ".os-check{display:block;margin:12px 0}" +
  `.os-consent,.os-identity{${PIN_TEXT}}` +
  `.os-consent-box{${PIN_CONTROL}display:inline-block!important;width:20px!important;height:20px!important;min-width:20px!important;min-height:20px!important;margin:0 8px 0 0!important;padding:0!important;appearance:auto!important;-webkit-appearance:checkbox!important;vertical-align:middle!important}` +
  `.os-submit{${PIN_CONTROL}display:inline-block!important;width:auto!important;height:auto!important;min-height:32px!important;margin:16px 0 0!important;padding:8px 20px!important;font-size:16px!important;line-height:20px!important;color:#ffffff!important;-webkit-text-fill-color:#ffffff!important;background:#1a1a1a!important;border:1px solid #1a1a1a!important;cursor:pointer!important}` +
  ".os-hp{position:absolute!important;left:-10000px!important;top:auto!important;width:1px!important;height:1px!important;overflow:hidden!important}" +
  ".os-form-gone{display:block;margin:16px 0;font-style:italic}";
export const OS_BASE_CSS = "*,*::before,*::after{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;line-height:1.5}img{max-width:100%;height:auto}";

export function pageStyle(pluginCss: string): string {
  return `@layer os-forms, os-base, plugin;\n@layer os-forms {${OS_FORMS_CSS}}\n@layer os-base {${OS_BASE_CSS}}\n@layer plugin {\n${pluginCss}\n}\n`;
}

export function pageDocument(o: { title: string; description: string | null; style: string; body: string }): string {
  return (
    "<!DOCTYPE html>\n<html>\n<head>\n" +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<title>${escText(o.title)}</title>\n` +
    (o.description === null ? "" : `<meta name="description" content="${escAttr(o.description)}">\n`) +
    `<style>${o.style}</style>\n` +
    "</head>\n<body>\n" +
    o.body +
    "\n</body>\n</html>\n"
  );
}

export async function styleHash(style: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(style)));
  return `'sha256-${btoa(String.fromCharCode(...digest))}'`;
}

const normalize = (s: string) => s.replace(/\r\n?/g, "\n");

function plainText(field: "title" | "description", value: unknown, max: number, problems: Problems): string | null {
  if (typeof value !== "string") {
    problems.add(`page.${field}`, `The ${field} must be text.`, field);
    return null;
  }
  const v = normalize(value);
  if ([...v].length > max) problems.add(`page.${field}`, `The ${field} can be at most ${max} characters.`, field);
  else if (/[\n\t]/.test(v) || CONTROL.test(v)) problems.add(`page.${field}`, `The ${field} is one line of text, with no control characters.`, field);
  else return v;
  return null;
}

// A public origin the kernel accepts: https:, or http: only on localhost or
// *.localhost (local development under astro dev and preview, docs/embed.md
// section 4.5; the dispatcher's rule, host-dispatch.ts originHost). A
// production build refuses local hosts (the package's build check), and the
// standalone deploy check requires https:.
export function acceptedOrigin(u: URL): boolean {
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname.endsWith(".localhost"));
}

export async function checkPage(input: PageInput, opts: PageOptions): Promise<PageResult> {
  const problems = new Problems();
  let origin: string;
  let base: URL;
  try {
    const parsed = new URL(opts.publicOrigin);
    if (!acceptedOrigin(parsed)) throw new Error("not https");
    origin = parsed.origin;
    base = new URL(opts.path, origin + "/");
  } catch {
    problems.add("page.origin", "The public origin must be an https: origin such as https://example.com (PUBLIC_ORIGIN), or http: on localhost in local development, with a page path.", "publicOrigin");
    return { ok: false, problems: problems.list };
  }

  if (typeof input.html !== "string") problems.add("page.html", "html must be text: a body fragment.", "html");
  if (input.css !== undefined && typeof input.css !== "string") problems.add("css.type", "css must be text.", "css");
  const title = input.title === undefined ? "" : plainText("title", input.title, PAGE_LIMITS.titleChars, problems);
  const description = input.description === undefined ? null : plainText("description", input.description, PAGE_LIMITS.descriptionChars, problems);
  if (problems.list.length > 0) return { ok: false, problems: problems.list };

  const html = normalize(input.html as string);
  const css = normalize((input.css as string | undefined) ?? "");
  const where = locator(html);
  const ctx: Ctx = { problems, where, base, origin, links: [], linkKeys: new Set(), assets: [], forms: [], email: opts.email !== undefined };

  let tree: El | null = null;
  if (utf8Length(html) > PAGE_LIMITS.fragmentBytes) problems.add("page.too-large", `The HTML can be at most ${PAGE_LIMITS.fragmentBytes / 1024} KiB.`, "html");
  else if (CONTROL.test(html)) problems.add("page.text", "The HTML holds a control character.", where(html.search(CONTROL)));
  else tree = parseFragment(html, ctx);

  const checked = problems.full ? null : checkCss(css, problems, ctx.assets);
  if (ctx.links.length > PAGE_LIMITS.links) problems.add("page.too-many-links", `A page can have at most ${PAGE_LIMITS.links} different links; this one has ${ctx.links.length}.`, "html");
  if (ctx.assets.length > PAGE_LIMITS.images) problems.add("page.too-many-images", `A page can use at most ${PAGE_LIMITS.images} different images; this one uses ${ctx.assets.length}.`, "html");
  if (ctx.forms.length > PAGE_LIMITS.forms) problems.add("page.too-many-forms", `A page can place at most ${PAGE_LIMITS.forms} different forms; this one places ${ctx.forms.length}.`, "html");
  if (problems.list.length > 0 || !tree || !checked) return { ok: false, problems: problems.list };

  const style = pageStyle(checked.served);
  const links = ctx.links;
  const body = serialize(tree.children, true, origin, opts.email ? opts.email.assetOrigin + ASSET_PATH : ASSET_PATH);
  return {
    ok: true,
    fragment: serialize(tree.children, false, origin),
    css,
    title: title as string,
    description,
    document: pageDocument({ title: title as string, description, style, body }),
    body,
    style,
    styleHash: await styleHash(style),
    links,
    offSiteHosts: [...new Set(links.flatMap((l) => (l.kind === "off-site" ? [l.host] : [])))].sort(),
    assets: ctx.assets,
    forms: ctx.forms,
  };
}
