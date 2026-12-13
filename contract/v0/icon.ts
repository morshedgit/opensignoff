// A plugin's icon (issue #270): an optional `icon.svg`, or `icon.png` holding
// a PNG as base64 text, in the bundle. The app shows it only as an image
// (`<img>` from a kernel URL), never inline in the page, so it can run
// nothing there. The validator still refuses an SVG with anything that could
// run or load something if the file were opened on its own: it accepts a
// fixed set of drawing elements and attributes, and nothing else.
//
// Pure TypeScript with no runtime dependencies (atob is in Node and workerd),
// shared by the validator, the kernel and the app.

export const ICON_FILES = ["icon.svg", "icon.png"] as const;
export type IconFile = (typeof ICON_FILES)[number];
// Caps: an SVG's text, and a PNG's decoded bytes.
export const MAX_ICON_SVG_BYTES = 64 * 1024;
export const MAX_ICON_PNG_BYTES = 256 * 1024;
// The smallest PNG, each side, so the icon stays sharp at 128 px on a
// high-density screen.
export const MIN_ICON_PNG_SIDE = 256;
export const MAX_ICON_PNG_SIDE = 2048;
// The longest attribute value an SVG icon may hold.
export const MAX_ICON_ATTRIBUTE_CHARS = 8 * 1024;

export type IconProblem = { code: string; file: string; message: string };

// The icon file of a bundle, or null.
export function bundleIcon(files: Record<string, string>): { file: IconFile; contentType: string; text: string } | null {
  if (typeof files["icon.svg"] === "string") return { file: "icon.svg", contentType: "image/svg+xml", text: files["icon.svg"] };
  if (typeof files["icon.png"] === "string") return { file: "icon.png", contentType: "image/png", text: files["icon.png"] };
  return null;
}

// The bytes the kernel serves for a bundle's icon.
export function iconBytes(icon: { file: IconFile; text: string }): Uint8Array {
  return icon.file === "icon.png" ? decodeBase64(icon.text) ?? new Uint8Array() : new TextEncoder().encode(icon.text);
}

export function iconProblems(files: Record<string, string>): IconProblem[] {
  const out: IconProblem[] = [];
  if (typeof files["icon.svg"] === "string" && typeof files["icon.png"] === "string") {
    out.push({ code: "icon.both", file: "icon.png", message: "a bundle has one icon: icon.svg or icon.png, not both" });
  }
  if (typeof files["icon.svg"] === "string") out.push(...svgProblems(files["icon.svg"]).map((message) => ({ code: message.code, file: "icon.svg", message: message.message })));
  if (typeof files["icon.png"] === "string") out.push(...pngProblems(files["icon.png"]).map((message) => ({ code: message.code, file: "icon.png", message: message.message })));
  return out;
}

// ---------------------------------------------------------------- PNG

function decodeBase64(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Width and height from the IHDR chunk, or null when it is not a PNG.
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  if (String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) !== "IHDR") return null;
  const u32 = (o: number) => ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
  return { width: u32(16), height: u32(20) };
}

function pngProblems(text: string): { code: string; message: string }[] {
  const bytes = decodeBase64(text);
  if (!bytes) return [{ code: "icon.invalid", message: "icon.png holds the PNG as base64 text, and this is not base64" }];
  if (bytes.length > MAX_ICON_PNG_BYTES) return [{ code: "icon.too-large", message: `icon.png is ${bytes.length} bytes; the limit is ${MAX_ICON_PNG_BYTES}` }];
  const size = pngSize(bytes);
  if (!size) return [{ code: "icon.invalid", message: "icon.png is not a PNG image" }];
  if (size.width < MIN_ICON_PNG_SIDE || size.height < MIN_ICON_PNG_SIDE) {
    return [{ code: "icon.too-small", message: `icon.png is ${size.width} x ${size.height}; it must be at least ${MIN_ICON_PNG_SIDE} x ${MIN_ICON_PNG_SIDE}` }];
  }
  if (size.width > MAX_ICON_PNG_SIDE || size.height > MAX_ICON_PNG_SIDE) {
    return [{ code: "icon.too-large", message: `icon.png is ${size.width} x ${size.height}; it may be at most ${MAX_ICON_PNG_SIDE} x ${MAX_ICON_PNG_SIDE}` }];
  }
  return [];
}

// ---------------------------------------------------------------- SVG

// The drawing elements an icon may use, lower case, without a namespace
// prefix. No script, style, foreignObject, image, a, text, animation or
// filter: nothing that runs, loads, links or holds markup of another kind.
const SVG_ELEMENTS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "defs", "lineargradient", "radialgradient",
  "stop", "clippath", "mask", "pattern", "symbol", "use", "title", "desc",
]);

// Presentation and geometry attributes, lower case, without a prefix. Any
// other attribute (every on*, style, and the rest) is refused.
const SVG_ATTRIBUTES = new Set([
  "xmlns", "version", "id", "class", "viewbox", "preserveaspectratio", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points", "pathlength", "transform", "fill", "fill-opacity", "fill-rule",
  "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray",
  "stroke-dashoffset", "opacity", "clip-path", "clip-rule", "mask", "offset", "stop-color", "stop-opacity", "gradientunits",
  "gradienttransform", "spreadmethod", "patternunits", "patterncontentunits", "patterntransform", "clippathunits",
  "maskunits", "maskcontentunits", "href", "role", "aria-hidden", "aria-label", "focusable", "space", "color", "visibility",
  "display", "vector-effect", "shape-rendering",
]);

// The functions an attribute value may call.
const SVG_FUNCTIONS = new Set(["url", "matrix", "translate", "scale", "rotate", "skewx", "skewy", "rgb", "rgba", "hsl", "hsla"]);

// The namespace declarations an SVG may carry (xmlns, xmlns:xlink).
const NAMESPACES = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink", "http://www.w3.org/XML/1998/namespace"]);

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

// An attribute value with its character references decoded, or null when
// one is not one of XML's own (no DTD, so no other can exist).
function decodeRefs(v: string): string | null {
  let bad = false;
  const out = v.replace(/&([^;\s&]*);?/g, (all, ref: string) => {
    if (!all.endsWith(";")) return ((bad = true), "");
    if (ref in NAMED_ENTITIES) return NAMED_ENTITIES[ref];
    const m = /^#(?:x([0-9a-f]{1,6})|([0-9]{1,7}))$/i.exec(ref);
    if (!m) return ((bad = true), "");
    const cp = m[1] ? parseInt(m[1], 16) : parseInt(m[2], 10);
    if (cp > 0x10ffff) return ((bad = true), "");
    return String.fromCodePoint(cp);
  });
  return bad ? null : out;
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1).toLowerCase();

// Why an SVG icon is refused: each problem once, in the order found.
export function svgProblems(text: string): { code: string; message: string }[] {
  const problems: { code: string; message: string }[] = [];
  const seen = new Set<string>();
  const add = (code: string, message: string) => {
    if (seen.has(message)) return;
    seen.add(message);
    problems.push({ code, message });
  };
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_ICON_SVG_BYTES) return [{ code: "icon.too-large", message: `icon.svg is ${bytes} bytes; the limit is ${MAX_ICON_SVG_BYTES}` }];
  const src = text.replace(/^﻿/, "");
  let i = 0;
  let root: string | null = null;
  // The XML declaration may open the file; nothing else of its kind may.
  const decl = /^\s*<\?xml\s[^?<>]*\?>/.exec(src);
  if (decl) i = decl[0].length;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) break;
    const rest = src.slice(lt);
    if (rest.startsWith("<!--")) {
      const end = src.indexOf("-->", lt + 4);
      if (end < 0) return [{ code: "icon.invalid", message: "icon.svg has a comment that is never closed" }];
      i = end + 3;
      continue;
    }
    if (rest.startsWith("<!")) {
      add("icon.unsafe", "icon.svg may not hold a DOCTYPE, an entity declaration or a CDATA section");
      const end = src.indexOf(">", lt);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (rest.startsWith("<?")) {
      add("icon.unsafe", "icon.svg may not hold a processing instruction (such as a stylesheet link)");
      const end = src.indexOf("?>", lt);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    const tag = /^<(\/?)([A-Za-z_][\w.:-]*)/.exec(rest);
    if (!tag) return [...problems, { code: "icon.invalid", message: "icon.svg is not well-formed: a '<' that starts no tag" }];
    const closing = tag[1] === "/";
    const name = tag[2];
    const local = localName(name);
    let j = lt + tag[0].length;
    if (!closing) {
      if (root === null) {
        root = local;
        if (local !== "svg") return [{ code: "icon.invalid", message: "icon.svg must be an SVG image: its first element is <svg>" }];
      }
      if (local === "script") add("icon.unsafe", "icon.svg may not hold a script");
      else if (local === "foreignobject") add("icon.unsafe", "icon.svg may not hold foreignObject");
      else if (!SVG_ELEMENTS.has(local)) add("icon.unsafe", `icon.svg may not use <${name}>: an icon uses only shapes, groups, gradients, masks and clip paths`);
    }
    // Attributes, up to the end of the tag.
    for (;;) {
      const ws = /^\s*/.exec(src.slice(j))![0];
      j += ws.length;
      if (j >= src.length) return [...problems, { code: "icon.invalid", message: `icon.svg is not well-formed: <${name}> is never closed` }];
      if (src[j] === ">") {
        j += 1;
        break;
      }
      if (src.startsWith("/>", j)) {
        j += 2;
        break;
      }
      if (closing) return [...problems, { code: "icon.invalid", message: `icon.svg is not well-formed: </${name}> has attributes` }];
      const attr = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(src.slice(j));
      if (!attr) return [...problems, { code: "icon.invalid", message: `icon.svg is not well-formed: an attribute of <${name}> is not name="value"` }];
      j += attr[0].length;
      const attrName = attr[1];
      const lower = attrName.toLowerCase();
      const raw = attr[3] ?? attr[4] ?? "";
      if (raw.length > MAX_ICON_ATTRIBUTE_CHARS) {
        add("icon.too-large", `icon.svg: the ${attrName} attribute holds ${raw.length} characters; the limit is ${MAX_ICON_ATTRIBUTE_CHARS}`);
        continue;
      }
      const value = decodeRefs(raw);
      if (value === null) {
        add("icon.invalid", `icon.svg: the ${attrName} attribute holds a character reference XML does not define`);
        continue;
      }
      const attrLocal = localName(attrName);
      if (lower === "xmlns" || lower.startsWith("xmlns:")) {
        if (!NAMESPACES.has(value.trim())) add("icon.unsafe", `icon.svg declares an unknown namespace: ${value.trim()}`);
        continue;
      }
      if (attrLocal.startsWith("on")) {
        add("icon.unsafe", `icon.svg may not use event attributes such as ${attrName}`);
        continue;
      }
      if (attrLocal === "href") {
        if (!/^#[A-Za-z_][\w.-]*$/.test(value.trim())) add("icon.unsafe", "icon.svg may refer only to its own parts (href=\"#id\"), never to another file or address");
        continue;
      }
      if (!SVG_ATTRIBUTES.has(attrLocal)) {
        add("icon.unsafe", attrLocal === "style" ? "icon.svg may not use the style attribute; use presentation attributes such as fill and stroke" : `icon.svg may not use the ${attrName} attribute`);
        continue;
      }
      // A CSS escape could spell url( or another function; none is needed.
      if (value.includes("\\")) {
        add("icon.unsafe", `icon.svg: the ${attrName} attribute may not hold a backslash`);
        continue;
      }
      // Only transform and colour functions, and url(#id) below.
      // The lookbehind starts each name at its first character, so a long
      // run of name characters is read once, not once per start (linear).
      const fns = [...value.matchAll(/(?<![\w-])([A-Za-z_-][\w-]*)\s*\(/g)].map((x) => x[1].toLowerCase());
      if (fns.some((f) => !SVG_FUNCTIONS.has(f))) {
        add("icon.unsafe", `icon.svg: the ${attrName} attribute uses a function an icon does not need (only url(#id), transforms and colours)`);
        continue;
      }
      // url(...) is allowed only for the SVG's own parts: url(#id).
      const urls = value.match(/url\s*\(([^)]*)\)?/gi) ?? [];
      if (urls.some((u) => !/^url\(\s*['"]?#[A-Za-z_][\w.-]*['"]?\s*\)$/i.test(u))) add("icon.unsafe", "icon.svg may refer only to its own parts (url(#id)), never to another file or address");
    }
    i = j;
  }
  if (root === null) add("icon.invalid", "icon.svg must be an SVG image: it has no <svg> element");
  return problems;
}
