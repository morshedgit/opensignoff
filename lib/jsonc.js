// JSONC reading and insert-only editing for the opensignoff CLI (docs/embed.md
// section 4.3): the site's wrangler.jsonc keeps its comments and formatting,
// and no character of it is removed. Plain JavaScript, no dependencies.

// Parses JSONC text into a tree of nodes with their offsets:
//   { type: "object" | "array" | "value", start, end, members?, items?, value? }
// `end` is the offset just after the node. Object members are
// { key, keyStart, value } and array items are nodes.
export function parseTree(text) {
  let i = 0;
  const fail = (msg) => {
    const line = text.slice(0, i).split("\n").length;
    throw new Error(`${msg} at line ${line}`);
  };
  const skip = () => {
    for (;;) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") i++;
      else if (c === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (c === "/" && text[i + 1] === "*") {
        const e = text.indexOf("*/", i + 2);
        if (e < 0) fail("unclosed comment");
        i = e + 2;
      } else return;
    }
  };
  const str = () => {
    const s = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    if (i >= text.length) fail("unclosed string");
    i++;
    return JSON.parse(text.slice(s, i));
  };
  const value = () => {
    skip();
    const start = i;
    const c = text[i];
    if (c === "{") {
      i++;
      const members = [];
      for (;;) {
        skip();
        if (text[i] === "}") break;
        if (text[i] !== '"') fail("expected a key");
        const keyStart = i;
        const key = str();
        skip();
        if (text[i] !== ":") fail("expected :");
        i++;
        members.push({ key, keyStart, value: value() });
        skip();
        if (text[i] === ",") i++;
        else if (text[i] !== "}") fail("expected , or }");
      }
      i++;
      return { type: "object", start, end: i, members };
    }
    if (c === "[") {
      i++;
      const items = [];
      for (;;) {
        skip();
        if (text[i] === "]") break;
        items.push(value());
        skip();
        if (text[i] === ",") i++;
        else if (text[i] !== "]") fail("expected , or ]");
      }
      i++;
      return { type: "array", start, end: i, items };
    }
    if (c === '"') {
      const v = str();
      return { type: "value", start, end: i, value: v };
    }
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) fail("unexpected character");
    i += m[0].length;
    return { type: "value", start, end: i, value: JSON.parse(m[0]) };
  };
  const root = value();
  skip();
  if (i < text.length) fail("unexpected text after the end");
  return root;
}

// The plain value of a node.
export function plain(node) {
  if (node.type === "object") return Object.fromEntries(node.members.map((m) => [m.key, plain(m.value)]));
  if (node.type === "array") return node.items.map(plain);
  return node.value;
}

export const parseJsonc = (text) => plain(parseTree(text));

// The node at a key path (strings for object keys), or undefined.
export function nodeAt(root, path) {
  let n = root;
  for (const k of path) {
    if (!n || n.type !== "object") return undefined;
    n = n.members.find((m) => m.key === k)?.value;
  }
  return n;
}

// One line, the style of wrangler.jsonc entries: { "name": "X", "class_name": "Y" }.
export function inline(v) {
  if (Array.isArray(v)) return `[${v.map(inline).join(", ")}]`;
  if (v && typeof v === "object") {
    const e = Object.entries(v);
    return e.length ? `{ ${e.map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(", ")} }` : "{}";
  }
  return JSON.stringify(v);
}

// Like inline, but a list of two or more objects, and an object that holds
// an object or such a list, take one line per entry. Continuation lines carry
// relative indent only; appendEntries adds the container's.
export function pretty(v) {
  const isObj = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x);
  const tall = (x) => (Array.isArray(x) ? x.filter(isObj).length >= 2 : isObj(x) && Object.values(x).some((y) => isObj(y) || tall(y)));
  if (!tall(v)) return inline(v);
  const pad = (t) => t.split("\n").join("\n  ");
  if (Array.isArray(v)) return "[\n  " + v.map((x) => pad(pretty(x))).join(",\n  ") + "\n]";
  return "{\n  " + Object.entries(v).map(([k, x]) => JSON.stringify(k) + ": " + pad(pretty(x))).join(",\n  ") + "\n}";
}

const lineStart = (text, at) => text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text, at) => {
  const e = text.indexOf("\n", at);
  return e < 0 ? text.length : e > 0 && text[e - 1] === "\r" ? e - 1 : e;
};
const indentOf = (text, at) => /^[ \t]*/.exec(text.slice(lineStart(text, at)))[0];

// Insertions into a container node (object or array) of `text`: each entry is
// the text of one member ('"key": value' or a value), whose own line breaks
// get the container's indent. Returns a list of { at, text } insertions;
// nothing of `text` is removed. The new entries follow the container's last
// entry: on the same line when the container closes on that line, else one
// per line with that entry's indent, after any comment on its line.
export function appendEntries(text, node, entries, nl = "\n") {
  if (!entries.length) return [];
  const kids = node.type === "object" ? node.members.map((m) => ({ start: m.keyStart, end: m.value.end })) : node.items;
  const close = node.end - 1;
  const indented = (e, ind) => e.split("\n").join(nl + ind);
  if (!kids.length) {
    // Empty: on one line between the brackets, or one per line inside a
    // multi-line empty container.
    const inner = text.slice(node.start + 1, close);
    if (!inner.includes("\n")) return [{ at: node.start + 1, text: node.type === "object" ? ` ${entries.join(", ")} ` : entries.join(", ") }];
    const ind = indentOf(text, close) + "  ";
    return [{ at: node.start + 1, text: entries.map((e) => `${nl}${ind}${indented(e, ind)}`).join(",") }];
  }
  const last = kids[kids.length - 1];
  // A comma after the last entry already (JSONC allows a trailing comma).
  // Whitespace and comments may sit between the entry and its comma.
  let j = last.end;
  for (;;) {
    if (/\s/.test(text[j]) && j < close) j++;
    else if (text.startsWith("//", j)) j = text.indexOf("\n", j) < 0 ? close : text.indexOf("\n", j);
    else if (text.startsWith("/*", j)) j = text.indexOf("*/", j) + 2;
    else break;
  }
  const trailing = text[j] === ",";
  if (lineStart(text, last.end) === lineStart(text, close)) {
    return trailing ? [{ at: j + 1, text: ` ${entries.join(", ")},` }] : [{ at: last.end, text: `, ${entries.join(", ")}` }];
  }
  const ind = indentOf(text, last.start);
  const after = trailing ? lineEnd(text, j) : lineEnd(text, last.end);
  const block = entries.map((e) => `${nl}${ind}${indented(e, ind)}`).join(",") + (trailing ? "," : "");
  return trailing ? [{ at: after, text: block }] : [{ at: last.end, text: "," }, { at: after, text: block }];
}

// Applies insertions (any order). Two at the same offset keep their order.
export function applyInsertions(text, insertions) {
  const sorted = insertions.map((x, n) => ({ ...x, n })).sort((a, b) => b.at - a.at || b.n - a.n);
  let out = text;
  for (const x of sorted) out = out.slice(0, x.at) + x.text + out.slice(x.at);
  return out;
}

// The line ending a file uses.
export const lineEnding = (text) => (text.includes("\r\n") ? "\r\n" : "\n");
