// Placeholders (issue #463, docs/contract.md section 3 "Placeholders"): one
// grammar and one checker for every email the core fills or checks, and for
// a plugin that fills its own (GATE.checkPlaceholders). Pure functions,
// shared by the kernel, the app and the other contract modules (flow.ts,
// internal.ts, footer.ts import from here, never the reverse), with no
// Worker imports.
//
// The grammar: {{<source>.<name>}} or a contact's bare name, each value with
// an optional fallback ({{first_name|there}}, at most 40 characters, no
// braces or "|"):
// - contact: {{name}}, {{first_name}}, {{email}}, {{phone}}; {{contact.name}}
//   and the like are the same placeholders (kept as aliases: the catalog uses
//   both spellings).
// - contact fields: {{field.<plugin>.<name>}}.
// - event values: {{event.<name>}}, a value the trigger's event declares (a
//   flow), or {{event.<a>[.<b>[.<c>]]}}, a path into its payload (a notice to
//   the team).
// - list sections (html and text only): {{#list.<plugin>.<name>}} ...
//   {{/list.<plugin>.<name>}}, with {{item.<field>}} inside; no fallback.
// - the footer (html and text only, issue #477): {{business.name}},
//   {{business.address}} and {{unsubscribe_url}}; no fallback. The email
//   channel fills them when each email goes (footer.ts), after the rest.
// - a plugin's own names (GATE.checkPlaceholders only): plain names the plugin
//   fills itself, spelled exactly as it lists them.
// Each caller passes the sources it allows (PlaceholderSources); anything
// else in "{{" is refused at the ask, never sent as written.
//
// The safety rules, in one place:
// - In the html a value goes only in text, or (a url, an image) as the whole
//   quoted href of <a> or <area> or src of <img> (itemPlaces); an html part
//   the scan cannot read as a browser does holds none (listHtmlProblem:
//   comment forms read two ways, a tag or quoted value never closed, <svg>,
//   <math>, a raw-text element never closed). <template> places no footer.
// - {{unsubscribe_url}} only as the whole quoted value of the first href of
//   an <a> that shows some text (linkProblem), on marketing email only.
// - A value filled in is text: HTML-escaped in the html, inert (inertText: no
//   script address, a leading scheme or "//" broken), and every "{{" in it
//   broken (quietBraces), so nothing filled in is ever read again as a
//   placeholder. The subject is one line.
// - For an event a visitor can cause, a subject shows only a value the
//   emitting plugin makes itself (ownValues).
import { EVENT_VALUE_NAME, type EventDataDecl } from "./event-data.ts";

// --- the grammar -------------------------------------------------------------

export const CONTACT_NAMES = ["name", "first_name", "email", "phone"] as const;
export type ContactName = (typeof CONTACT_NAMES)[number];
const SEG = EVENT_VALUE_NAME.source.slice(1, -1);
const PLUGIN = "[a-z][a-z0-9-]{1,39}";
const FIELD = "[a-z][a-z0-9_]{0,39}";
// A fallback: up to 40 characters, no braces and no "|".
const FALLBACK = "(?:\\|([^{}|]{0,40}))?";
// A value placeholder of the core's sources: [1] its name as written, [2] its
// fallback. Contact, contact field or event (up to three names).
export const PLACEHOLDER = new RegExp(`\\{\\{\\s*((?:contact\\.)?(?:name|first_name|email|phone)|field\\.${PLUGIN}\\.${FIELD}|event\\.${SEG}(?:\\.${SEG}){0,2})\\s*${FALLBACK}\\}\\}`, "g");
// Issue #460: one event value (a single name, as a flow's emails use it):
// [1] the name, [2] the fallback.
export const EVENT_FIELD = new RegExp(`\\{\\{\\s*event\\.(${SEG})\\s*${FALLBACK}\\}\\}`, "g");
// Issue #436: a list's item field, inside a section only; no fallback.
export const ITEM_FIELD = new RegExp(`\\{\\{\\s*item\\.(${FIELD})\\s*\\}\\}`, "g");
export const LIST_REF = new RegExp(`^${PLUGIN}\\.${FIELD}$`);
const SECTION_TAG = new RegExp(`\\{\\{\\s*([#/])list\\.(${PLUGIN}\\.${FIELD})\\s*\\}\\}`, "g");
// Issue #477: one footer placeholder; its first group names it. No fallback.
export const FOOTER_PLACEHOLDER = /\{\{\s*(unsubscribe_url|business\.name|business\.address)\s*\}\}/g;
export const LIST_SECTIONS_MAX = 5;

// A placeholder's name in the one spelling: {{contact.name}} is {{name}}.
export const canonicalName = (name: string): string => (name.startsWith("contact.") ? name.slice(8) : name);

// The sources a caller allows. `event`: "value" for {{event.<name>}} (one
// name a declaration covers), "path" for up to three names into a payload.
// `business` and `unsubscribe`: the footer's, in the html and the text only.
// `own`: a plugin's own names, spelled exactly as listed (no aliases).
export type PlaceholderSources = {
  readonly contact?: boolean;
  readonly fields?: boolean;
  readonly event?: "value" | "path";
  readonly lists?: boolean;
  readonly business?: boolean;
  readonly unsubscribe?: boolean;
  readonly own?: readonly string[];
};
export type PlaceholderPart = "subject" | "html" | "text";

// Whether a value placeholder (PLACEHOLDER's first group) is one `s` allows.
export function allowedName(name: string, s: PlaceholderSources): boolean {
  if (name.startsWith("event.")) return s.event === "path" || (s.event === "value" && !name.slice(6).includes("."));
  if (name.startsWith("field.")) return !!s.fields;
  return !!s.contact;
}

// Each value placeholder `s` allows replaced by `fill(name, fallback)`, its
// name in the one spelling; any other is left as written (the ask refused
// it, or another pass fills it).
export function fillPlaceholders(t: string, s: PlaceholderSources, fill: (name: string, fallback: string | undefined) => string): string {
  return t.replace(PLACEHOLDER, (m, name: string, fallback: string | undefined) => (allowedName(name, s) ? fill(canonicalName(name), fallback) : m));
}

// The value placeholders of `t` that `s` allows, by name in the one spelling.
export function placeholderNames(t: string, s: PlaceholderSources): string[] {
  return [...new Set([...t.matchAll(PLACEHOLDER)].filter((m) => allowedName(m[1], s)).map((m) => canonicalName(m[1])))];
}

// Own names are plain (a lowercase letter, then lowercase letters, digits
// or _), so they need no escaping.
const ownPattern = (own: readonly string[]) => new RegExp(`\\{\\{\\s*(?:${own.join("|")})\\s*${FALLBACK}\\}\\}`, "g");

// The placeholders of one part that `s` does not allow, as written ("{{" for
// one never closed). List sections are taken out first (their own problems
// are listSections'), and inside them the item fields.
export function unknownPlaceholders(part: PlaceholderPart, t: string, s: PlaceholderSources): string[] {
  let rest = t;
  if (part !== "subject" && s.lists) {
    const parts = listSections(t);
    if (typeof parts !== "string") rest = parts.map((x) => (typeof x === "string" ? x : x.inner.replace(ITEM_FIELD, ""))).join("");
  }
  if (part !== "subject") rest = rest.replace(FOOTER_PLACEHOLDER, (m, which: string) => ((which === "unsubscribe_url" ? s.unsubscribe : s.business) ? "" : m));
  rest = rest.replace(PLACEHOLDER, (m, name: string) => (allowedName(name, s) ? "" : m));
  if (s.own?.length) rest = rest.replace(ownPattern(s.own), "");
  if (!rest.includes("{{")) return [];
  return [...new Set([...rest.matchAll(/\{\{([^{}]{0,80}?)\}\}|\{\{/g)].map((m) => (m[1] === undefined ? "{{" : `{{${m[1].trim()}}}`)))];
}

// What a person may write in `part`, in plain words, for a refusal.
export function knownPlaceholderWords(part: PlaceholderPart, s: PlaceholderSources): string {
  const values = [
    ...(s.contact ? ["{{name}}", "{{first_name}}", "{{email}}", "{{phone}}"] : []),
    ...(s.own ?? []).map((n) => `{{${n}}}`),
    ...(s.fields ? ["{{field.<plugin>.<name>}}"] : []),
    ...(s.event === "value" ? ["{{event.<name>}} (a value the trigger's event carries)"] : s.event === "path" ? ["{{event.<name>}} (up to three names, such as {{event.answers.message}})"] : []),
  ];
  const list = values.length > 1 ? `${values.slice(0, -1).join(", ")}, or ${values[values.length - 1]}` : (values[0] ?? "none");
  let out = `${part === "subject" ? "placeholders in a subject may be" : "placeholders may be"} ${list}, each with an optional fallback such as {{${s.contact ? "first_name" : (s.own?.[0] ?? "name")}|there}}`;
  if (part === "subject") {
    if (s.lists) out += "; list sections go in the html and the text only";
    if (s.business || s.unsubscribe) out += "; the footer's placeholders go in the html and the text only";
    return out;
  }
  if (s.lists) out += "; {{#list.<plugin>.<name>}} ... {{/list.<plugin>.<name>}} sections, inside which {{item.<field>}} is filled for each item";
  const footer = [...(s.business ? ["{{business.name}}", "{{business.address}}"] : []), ...(s.unsubscribe ? ["{{unsubscribe_url}}"] : [])];
  if (footer.length) out += `; and the footer's ${footer.length > 1 ? `${footer.slice(0, -1).join(", ")} and ${footer[footer.length - 1]}` : footer[0]}`;
  return out;
}

// --- list sections ------------------------------------------------------------

// Issue #436: one part cut into its text and its list sections, in order.
// A section has its list, its markup (the layout of one item) and where the
// markup starts in the part. What is wrong, as a string.
// `end`: where the text after its closing tag starts.
export type ListSection = { list: string; inner: string; at: number; end: number };
export function listSections(t: string): (string | ListSection)[] | string {
  const out: (string | ListSection)[] = [];
  let open: { list: string; end: number } | null = null;
  let last = 0;
  let n = 0;
  for (const m of t.matchAll(SECTION_TAG)) {
    const at = m.index!;
    if (m[1] === "#") {
      if (open) return `{{#list.${m[2]}}} opens inside the section of list ${open.list}; sections follow one another, never nested`;
      if (++n > LIST_SECTIONS_MAX) return `an email part may hold at most ${LIST_SECTIONS_MAX} list sections`;
      out.push(t.slice(last, at));
      open = { list: m[2], end: at + m[0].length };
    } else {
      if (!open) return `{{/list.${m[2]}}} closes a section that was not opened`;
      if (open.list !== m[2]) return `{{/list.${m[2]}}} closes the section of list ${open.list}`;
      out.push({ list: open.list, inner: t.slice(open.end, at), at: open.end, end: at + m[0].length });
      open = null;
    }
    last = at + m[0].length;
  }
  if (open) return `the section of list ${open.list} is never closed with {{/list.${open.list}}}`;
  out.push(t.slice(last));
  return out;
}

// --- where a placeholder sits in the html --------------------------------------

// Issue #436: where each {{item.<field>}} sits in an email's html, from a
// small scan of the whole part that knows tags, attribute names, quotes,
// comments and the raw-text elements (script, style, textarea, title).
// "text": in a text node; "href" or "src": the whole quoted value of that
// attribute (only a url or an image field may go there, decided at the
// ask); "bad": anywhere else (another attribute, an unquoted value, part of
// a value, an attribute name, a comment, inside script or style, a
// declaration), with why.
// Issue #460: `pattern` finds other placeholders the same way (EVENT_FIELD:
// an event's values), its first group the field. An href or src place has
// `tag`: the element's name and where its start tag begins and ends.
// Issue #463: a placeholder in part of a quoted href of <a> or <area> or src
// of <img> is "bad" with `partial`: "path" after a fixed scheme://host and a
// "/", "?" or "#" (it cannot choose the address's scheme or host), "start"
// anywhere else in it. Only a caller that URL-encodes a value there (a
// plugin's own, GATE.checkPlaceholders) may accept a "path".
export type ItemPlace = { field: string; at: number; where: "text" | "href" | "src" | "bad"; why?: string; tag?: { name: string; from: number; to: number }; partial?: "start" | "path" };
// Issue #477: <template> too: its content is never shown.
// Where a raw-text element that starts before `from` ends: the index of its
// "</name" followed by a space, "/" or ">", at or after `from`; null when
// it never does. A search from the index, so a part with many such elements
// is read once, not once each.
function rawTextEnd(html: string, name: string, from: number): number | null {
  const re = new RegExp(`</${name}(?=[\\s/>])`, "gi");
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? m.index : null;
}
export const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template"]);
// A fixed address before a placeholder in a link: http or https, a host of
// letters, digits, dots and hyphens with an optional port, then "/", "?" or
// "#"; and no "\\" (a browser reads it as "/"), "&" (a character reference
// could hide one), "%" or "@" anywhere before the placeholder. The exact
// reference "&amp;" is the one "&" allowed (issue #483): it can only be an
// ampersand, never a "/" or a host character.
const FIXED_HOST = /^\s*https?:\/\/[A-Za-z0-9.-]+(?::\d+)?[\/?#]/i;
const fixedHost = (prefix: string): boolean => FIXED_HOST.test(prefix) && !/[\\&%@]/.test(prefix.replace(/&amp;/g, ""));
export function itemPlaces(html: string, pattern: RegExp = ITEM_FIELD): ItemPlace[] {
  const items = [...html.matchAll(pattern)].map((m) => ({ field: m[1], at: m.index!, end: m.index! + m[0].length }));
  if (!items.length) return [];
  const out: ItemPlace[] = [];
  const mark = (from: number, to: number, where: ItemPlace["where"], why?: string) => {
    // The items are in order: start at the first at or after `from`.
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].at < from) lo = mid + 1;
      else hi = mid;
    }
    for (let x = lo; x < items.length && items[x].at < to; x++) out.push({ field: items[x].field, at: items[x].at, where, ...(why ? { why } : {}) });
  };
  const n = html.length;
  let i = 0;
  let textFrom = 0;
  while (i < n) {
    if (html[i] !== "<") {
      i++;
      continue;
    }
    mark(textFrom, i, "text");
    if (html.startsWith("<!--", i)) {
      // As a browser reads it: "<!-->" and "<!--->" are empty comments, and
      // a comment ends at the first "-->" or "--!>".
      let to: number;
      if (html.startsWith("<!-->", i)) to = i + 5;
      else if (html.startsWith("<!--->", i)) to = i + 6;
      else {
        const ends = [html.indexOf("-->", i + 4), html.indexOf("--!>", i + 4)].filter((x) => x >= 0);
        to = ends.length ? Math.min(...ends) + (html.startsWith("--!>", Math.min(...ends)) ? 4 : 3) : n;
      }
      mark(i, to, "bad", "inside an HTML comment");
      i = textFrom = to;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const close = html.indexOf(">", i);
      const to = close < 0 ? n : close + 1;
      mark(i, to, "bad", "inside an HTML declaration");
      i = textFrom = to;
      continue;
    }
    const tag = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 200));
    if (!tag) {
      // A "<" that opens no tag is text.
      i++;
      continue;
    }
    const closing = tag[1] === "/";
    const name = tag[2].toLowerCase();
    let j = i + tag[0].length;
    mark(i, j, "bad", "in a tag name");
    const linked: ItemPlace[] = [];
    // The attributes, up to the tag's ">".
    for (;;) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n || html[j] === ">") break;
      const a = j;
      while (j < n && !/[\s/>=]/.test(html[j])) j++;
      const attr = html.slice(a, j).toLowerCase();
      mark(a, j, "bad", "in an attribute name");
      let k = j;
      while (k < n && /\s/.test(html[k])) k++;
      if (html[k] !== "=") continue;
      k++;
      while (k < n && /\s/.test(html[k])) k++;
      const q = html[k];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, k + 1);
        // Issue #477: a quote never closed holds no value, whole or not.
        if (close < 0) {
          mark(k + 1, n, "bad", "in a quoted value that is never closed");
          j = n;
          break;
        }
        const to = close;
        const whole = items.find((it) => it.at === k + 1 && it.end === to);
        // href only on a and area, src only on img.
        const linkAttr = (attr === "href" && (name === "a" || name === "area")) || (attr === "src" && name === "img");
        if (whole && !closing && linkAttr) {
          const p: ItemPlace = { field: whole.field, at: whole.at, where: attr as "href" | "src" };
          linked.push(p);
          out.push(p);
        } else if (linkAttr && !closing) {
          for (const it of items) {
            if (it.at < k + 1 || it.at >= to) continue;
            out.push({ field: it.field, at: it.at, where: "bad", why: `in ${attr}, but not as its whole value`, partial: fixedHost(html.slice(k + 1, it.at)) ? "path" : "start" });
          }
        } else
          mark(
            k + 1,
            to,
            "bad",
            linkAttr ? `in ${attr}, but not as its whole value` : attr === "href" || attr === "src" ? `in ${attr} of <${name}>; only <a href>, <area href> and <img src> may hold one` : `in the attribute ${attr || "(no name)"}; only a whole href or src value may hold one`,
          );
        j = close + 1;
      } else {
        const a2 = k;
        while (k < n && !/[\s>]/.test(html[k])) k++;
        mark(a2, k, "bad", `in the unquoted value of ${attr || "an attribute"}`);
        j = k;
      }
    }
    // Issue #477: a start tag with no ">" is never a tag a link can be
    // read from.
    if (j >= n) {
      for (const p of linked) {
        p.where = "bad";
        p.why = "in a tag that is never closed";
      }
      textFrom = n;
      break;
    }
    for (const p of linked) p.tag = { name, from: i, to: Math.min(n, j + 1) };
    i = textFrom = Math.min(n, j + 1);
    if (!closing && RAW_TEXT.has(name)) {
      // It ends only at "</name" followed by a space, "/" or ">".
      const to = rawTextEnd(html, name, i) ?? n;
      mark(i, to, "bad", `inside <${name}>`);
      i = textFrom = to;
    }
  }
  mark(textFrom, n, "text");
  return out.sort((a, b) => a.at - b.at);
}

// Issue #477: whether a start or end tag is never closed: no ">" after it,
// or a quoted attribute value with no closing quote. Read as itemPlaces
// reads tags (comments, declarations and raw-text elements skipped).
export function unclosedTag(html: string): boolean {
  const n = html.length;
  let i = 0;
  while (i < n) {
    if (html[i] !== "<") {
      i++;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) return true;
      i = end + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const close = html.indexOf(">", i);
      if (close < 0) return true;
      i = close + 1;
      continue;
    }
    const tag = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 200));
    if (!tag) {
      i++;
      continue;
    }
    let j = i + tag[0].length;
    for (;;) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n) return true;
      if (html[j] === ">") break;
      while (j < n && !/[\s/>=]/.test(html[j])) j++;
      let k = j;
      while (k < n && /\s/.test(html[k])) k++;
      if (html[k] !== "=") continue;
      k++;
      while (k < n && /\s/.test(html[k])) k++;
      const q = html[k];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, k + 1);
        if (close < 0) return true;
        j = close + 1;
      } else {
        while (k < n && !/[\s>]/.test(html[k])) k++;
        j = k;
      }
    }
    i = j + 1;
    const name = tag[2].toLowerCase();
    if (!tag[1] && RAW_TEXT.has(name)) {
      const end = rawTextEnd(html, name, i);
      if (end === null) return false;
      i = end;
    }
  }
  return false;
}

// Issue #436: what makes an html part that holds a value unsafe to read the
// way itemPlaces does, whatever the values: comment forms browsers read in
// more than one way ("--!>", "<!-->", "<!--->"), a raw-text element (script,
// style, ...) that is never closed, or <svg> or <math> (issue #442: inside
// them a browser reads tags in <style> and <title>, which the scan takes as
// raw text). Issue #460: the same for an html part with an event value
// (`what`); issue #477: a start tag or quoted value never closed. A message,
// or null.
export function listHtmlProblem(html: string, what = "a list section"): string | null {
  if (/--!>|<!-->|<!--->/.test(html)) return `an html part with ${what} may not hold "--!>", "<!-->" or "<!--->"`;
  if (unclosedTag(html)) return `an html part with ${what} must close every tag with ">" and every quoted value with its quote`;
  for (const m of html.matchAll(/<([a-zA-Z][^\s/>]*)/g)) {
    const name = m[1].toLowerCase();
    if (name === "svg" || name === "math") return `an html part with ${what} may not hold <${name}>`;
    if (!RAW_TEXT.has(name)) continue;
    const gt = html.indexOf(">", m.index!);
    if (gt < 0 || rawTextEnd(html, name, gt) === null) return `an html part with ${what} must close every <${name}> with </${name}>`;
  }
  return null;
}

// --- the footer's places (issue #477) -----------------------------------------

// The value of the first attribute named href in a start tag, whatever
// its form: { at, end } in the tag's text when it is quoted, null when
// that first href is empty, unquoted or has no value, undefined when the
// tag has no href.
function firstHref(tag: string): { at: number; end: number } | null | undefined {
  const n = tag.length;
  let j = /^<[a-zA-Z][^\s/>]*/.exec(tag)?.[0].length ?? n;
  for (;;) {
    while (j < n && /[\s/]/.test(tag[j])) j++;
    if (j >= n || tag[j] === ">") return undefined;
    const a = j;
    while (j < n && !/[\s/>=]/.test(tag[j])) j++;
    const href = tag.slice(a, j).toLowerCase() === "href";
    let k = j;
    while (k < n && /\s/.test(tag[k])) k++;
    if (tag[k] !== "=") {
      if (href) return null;
      continue;
    }
    k++;
    while (k < n && /\s/.test(tag[k])) k++;
    const q = tag[k];
    if (q === '"' || q === "'") {
      const close = tag.indexOf(q, k + 1);
      if (close < 0) return null;
      if (href) return { at: k + 1, end: close };
      j = close + 1;
    } else {
      if (href) return null;
      while (k < n && !/[\s>]/.test(tag[k])) k++;
      j = k;
    }
  }
}

// Characters that show nothing: spaces, no-break spaces, joiners and the
// like.
const BLANK = /[\s\u00a0\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3164\ufeff\uffa0]/g;
// Named character references that show nothing.
const NAMED_BLANK: Record<string, string> = { nbsp: " ", ensp: " ", emsp: " ", emsp13: " ", emsp14: " ", numsp: " ", puncsp: " ", thinsp: " ", hairsp: " ", zwj: "", zwnj: "", shy: "", lrm: "", rlm: "", nobreak: "", tab: " ", newline: " ", nonbreakingspace: "", zerowidthspace: "", negativethinspace: "", negativemediumspace: "", negativethickspace: "", negativeverythinspace: "", invisibletimes: "", invisiblecomma: "", applyfunction: "" };

// The text a link shows: the text after its start tag up to its </a> or a
// next <a>, read as the scan reads (comments, declarations, tags with their
// quoted values and raw-text elements are not text), character references
// decoded. Only text counts: an image alone shows no words.
function linkText(html: string, from: number): string {
  const n = html.length;
  let out = "";
  let i = from;
  while (i < n) {
    if (html[i] !== "<") {
      out += html[i++];
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const tag = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 200));
    if (!tag) {
      out += html[i++];
      continue;
    }
    const name = tag[2].toLowerCase();
    if (name === "a") break;
    let j = i + tag[0].length;
    for (;;) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n || html[j] === ">") break;
      while (j < n && !/[\s/>=]/.test(html[j])) j++;
      let k = j;
      while (k < n && /\s/.test(html[k])) k++;
      if (html[k] !== "=") continue;
      k++;
      while (k < n && /\s/.test(html[k])) k++;
      const q = html[k];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, k + 1);
        j = close < 0 ? n : close + 1;
      } else {
        while (k < n && !/[\s>]/.test(html[k])) k++;
        j = k;
      }
    }
    i = j + 1;
    if (!tag[1] && RAW_TEXT.has(name)) {
      i = rawTextEnd(html, name, i) ?? n;
    }
  }
  return out
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_m, hex: string | undefined, dec: string | undefined) => {
      const c = hex ? parseInt(hex, 16) : Number(dec);
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : "\ufffd";
    })
    .replace(/&([a-z0-9]+);?/gi, (m, name: string) => NAMED_BLANK[name.toLowerCase()] ?? m);
}

// Why the place of an {{unsubscribe_url}} is not one the kernel honours, or
// null when it is: the whole quoted value of the first href of an <a>
// (whatever form that first href takes), and the link shows some text
// before its </a> (or a next <a>).
export function linkProblem(html: string, p: ItemPlace): string | null {
  if (p.where !== "href" || p.tag?.name !== "a") return p.why ?? (p.where === "text" ? "in text" : `in ${p.where}, not the href of an <a>`);
  const first = firstHref(html.slice(p.tag.from, p.tag.to));
  if (!first || p.tag.from + first.at !== p.at) return "not in the first href of its <a>, which is the one a mail app reads";
  if (!linkText(html, p.tag.to).replace(BLANK, "")) return "in a link with no visible text";
  return null;
}

// A <template> element: its content is parsed as HTML but never shown, and
// where it ends is not plain to read, so an HTML part with one places no
// footer part.
const TEMPLATE = /<template(?=[\s/>])/i;

// The footer placeholders of one HTML part and where each sits; null when
// the part is one the scan cannot read as a browser does (then none is
// placed).
export function footerPlaces(html: string): Map<number, ItemPlace> | null {
  if (listHtmlProblem(html) || TEMPLATE.test(html)) return null;
  return new Map(itemPlaces(html, FOOTER_PLACEHOLDER).map((p) => [p.at, p]));
}

// What is wrong with where an email part places the footer placeholders, for
// an ask that sees the email before it goes (a flow's emails, a notice to
// the team, a plugin's check). `part`: "subject" takes none; `marketing`:
// whether {{unsubscribe_url}} may be used at all. Each problem in plain
// words.
export function footerPlaceProblems(part: PlaceholderPart, t: string, marketing: boolean): string[] {
  const found = [...t.matchAll(FOOTER_PLACEHOLDER)];
  if (!found.length) return [];
  if (part === "subject") return ["{{business.name}}, {{business.address}} and {{unsubscribe_url}} go in the html and the text, not the subject"];
  const out: string[] = [];
  if (!marketing && found.some((m) => m[1] === "unsubscribe_url")) out.push("{{unsubscribe_url}} is for marketing email only; this email carries no unsubscribe link");
  if (part === "html") {
    const unsafe = listHtmlProblem(t, "a footer placeholder") ?? (TEMPLATE.test(t) ? "an html part with a footer placeholder may not hold a <template> element" : null);
    if (unsafe) return [...out, unsafe];
    const places = footerPlaces(t)!;
    for (const m of found) {
      const p = places.get(m.index!);
      if (m[1] === "unsubscribe_url") {
        const why = p ? linkProblem(t, p) : "in a place the scan cannot read";
        if (marketing && why) out.push(`{{unsubscribe_url}} is ${why}; it may go only as the whole quoted value of the first href of an <a> with visible text, such as <a href="{{unsubscribe_url}}">unsubscribe</a>`);
      } else if (p?.where !== "text") out.push(`{{${m[1]}}} is ${p?.why ?? `in ${p?.where ?? "a place the scan cannot read"}`}; it may go only in text`);
    }
  }
  return [...new Set(out)];
}

// --- the ask-time check ---------------------------------------------------------

// One problem with the placeholders of one part. `code`: "unknown" (not a
// placeholder the caller allows), "list" (a section), "html" (an html part
// the scan cannot read), "place" (a value where none may go), "footer" (a
// footer placeholder's place or purpose). `placeholder`: as written, when
// the problem is about one.
export type PlaceholderProblem = { part: PlaceholderPart; code: string; message: string; placeholder?: string };

// Every problem with the placeholders of one part, whatever their values:
// list sections (when allowed), the html scan for an html part that places
// a list item or an event value, each item and event value's place, the
// footer's places, and anything in "{{" the caller does not allow.
// `marketing`: whether {{unsubscribe_url}} may be used (when allowed at
// all). `partial`: a plugin URL-encodes an event value it puts in part of a
// link's address, so such a place is left to eventPlaceProblems.
export function placeholderProblems(part: PlaceholderPart, t: string, s: PlaceholderSources, o: { marketing?: boolean; partial?: boolean } = {}): PlaceholderProblem[] {
  const out: PlaceholderProblem[] = [];
  const bad = (code: string, message: string, placeholder?: string) => out.push({ part, code, message, ...(placeholder ? { placeholder } : {}) });
  const parts = part !== "subject" && s.lists ? listSections(t) : [t];
  if (typeof parts === "string") {
    bad("list", parts);
    return out;
  }
  const sections = parts.some((x) => typeof x !== "string");
  const events = part === "html" && s.event === "value" ? itemPlaces(t, EVENT_FIELD) : [];
  if (part === "html" && (sections || events.length)) {
    const unsafe = listHtmlProblem(t, sections ? "a list section" : "an event value");
    if (unsafe) bad("html", unsafe);
  }
  if (part === "html" && s.lists) for (const p of itemPlaces(t).filter((x) => x.where === "bad")) bad("place", `{{item.${p.field}}} is ${p.why}; a list's value may go only in text, or as the whole quoted value of an href or src attribute`, `{{item.${p.field}}}`);
  for (const p of events.filter((x) => x.where === "bad" && !(o.partial && x.partial))) bad("place", `{{event.${p.field}}} is ${p.why}; an event's value may go only in text, or as the whole quoted value of an href or src attribute`, `{{event.${p.field}}}`);
  if (part !== "subject" && (s.business || s.unsubscribe)) for (const m of footerPlaceProblems(part, t, !!s.unsubscribe && o.marketing !== false)) bad("footer", m);
  const unknown = unknownPlaceholders(part, t, s);
  if (unknown.length) bad("unknown", knownPlaceholderWords(part, s), unknown[0]);
  return out;
}

// --- event values ------------------------------------------------------------------

// Issue #460: the event values one or more emails use, by name: the first
// email that uses each (`at`), and where: in a subject, in a plain-text
// part, and each place in an html part (itemPlaces).
export type EventUse = { at: string; subject: boolean; plain: boolean; places: ItemPlace[] };
export function eventUsesOf(emails: readonly { at: string; subject: string; html: string; text: string }[]): Map<string, EventUse> {
  const out = new Map<string, EventUse>();
  for (const e of emails) {
    const use = (name: string) => out.get(name) ?? out.set(name, { at: e.at, subject: false, plain: false, places: [] }).get(name)!;
    for (const m of e.subject.matchAll(EVENT_FIELD)) use(m[1]).subject = true;
    for (const m of e.text.matchAll(EVENT_FIELD)) use(m[1]).plain = true;
    for (const p of itemPlaces(e.html, EVENT_FIELD)) use(p.field).places.push(p);
  }
  return out;
}

// Issue #460: what is wrong with the event values emails use, given what the
// trigger's event declares (GATE.triggers() data; "*": any name; undefined:
// none): a name it does not declare, a url anywhere but a whole href or src
// or the plain-text part, a text or number as an href or src, and, for an
// event a visitor can cause (`visitor`), a value in a subject that the
// emitting plugin does not make itself (`own`, its events.emits[].ownValues):
// a subject is shown before the email is opened, so it carries nothing a
// visitor typed. With `partial` (a plugin that URL-encodes it), a value in
// part of a link's address after a fixed scheme://host/ is accepted, and
// anywhere else in one is an address only a url may be. A place no value may
// take is placeholderProblems'.
// `code`: "event.none", "event.undeclared", "event.url-subject",
// "event.url-text", "event.address", "event.subject" or "place".
export type EventValueProblem = { path: string; name: string; code: string; message: string };
export function eventPlaceProblems(uses: ReadonlyMap<string, EventUse>, event: string, decl: EventDataDecl | undefined, o: { own?: readonly string[]; visitor: boolean; partial?: boolean }): EventValueProblem[] {
  const own = o.own ?? [];
  const out: EventValueProblem[] = [];
  const offered = Object.entries(decl ?? {}).filter(([n]) => n !== "*").map(([n, t]) => `{{event.${n}}} (${t})`);
  for (const [name, u] of uses) {
    const type = decl?.[name] ?? decl?.["*"];
    const ph = `{{event.${name}}}`;
    const bad = (code: string, message: string) => out.push({ path: u.at, name, code, message });
    if (!decl) bad("event.none", `${ph}: the event ${event} carries no values, so nothing can fill it in`);
    else if (!type) bad("event.undeclared", `${ph} is not a value the event ${event} carries${offered.length ? `; it carries ${offered.join(", ")}` : ""}`);
    else if (type === "url") {
      if (u.subject) bad("event.url-subject", `${ph} is a web address, so it cannot go in the subject; put it in a link's href (or the plain-text part)`);
      if (u.places.some((p) => p.where === "text")) bad("event.url-text", `${ph} is a web address; in the html it may stand only as the whole quoted href of <a> or <area> or src of <img>`);
      if (o.partial && u.places.some((p) => p.partial === "start")) bad("place", `${ph} is in part of a link's or an image's address where it could choose its scheme or host; a web address goes only as the whole quoted href or src`);
    } else if (u.places.some((p) => p.where === "href" || p.where === "src" || (o.partial && p.partial === "start"))) bad("event.address", `${ph} is ${type === "text" ? "text" : "a number"}, so it cannot be a link's or an image's address; only a url value can`);
    if (type && type !== "url" && u.subject && o.visitor && !own.includes(name))
      bad("event.subject", `${ph} cannot go in the subject: whoever caused the ${event} event (a website visitor, for example) may have typed it, and a subject is read before the email is opened. A subject may use only a value the emitting plugin makes itself (its manifest's events.emits[].ownValues); put this one in the html or the text`);
  }
  return out;
}

// --- GATE.checkPlaceholders ----------------------------------------------------------

// Issue #463: the request a plugin sends to check an email it fills itself
// before it asks (GATE.checkPlaceholders): its subject, html and text; the
// names it fills (`names`: plain names such as first_name or link, each
// 1 to 40 lowercase letters, digits and _ , spelled exactly as it fills
// them); the trigger's event when the email takes its values (`event`); and
// whether it is marketing email (`purpose`), which alone may place
// {{unsubscribe_url}}. The request
// (types.ts PlaceholderCheck) as the kernel reads it:
export type CheckRequest = { subject: string; html: string; text: string; names: readonly string[]; event: string | null; purpose: "marketing" | "transactional" };
export const CHECK_NAMES_MAX = 40;
const OWN_NAME = /^[a-z][a-z0-9_]{0,39}$/;
// The flow's HTML_MAX, and the most "{{" one request may hold: the check
// reads each part once, so it stays cheap.
const PART_MAX = 500_000;
export const PLACEHOLDERS_MAX = 500;

// The request as the kernel reads it, or what is wrong with it.
export function placeholderCheckOf(v: unknown): CheckRequest | string {
  const shape = "the request is { subject, html?, text?, names?: [plain names the plugin fills], event?: \"<the trigger's event>\", purpose?: \"marketing\" | \"transactional\" }";
  if (!v || typeof v !== "object" || Array.isArray(v)) return shape;
  const r = v as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !["subject", "html", "text", "names", "event", "purpose"].includes(k));
  if (extra.length) return `${shape}; unexpected ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}`;
  for (const k of ["subject", "html", "text"] as const) if (r[k] !== undefined && (typeof r[k] !== "string" || (r[k] as string).length > PART_MAX)) return `${k} is a text of at most ${PART_MAX} characters`;
  if (typeof r.subject !== "string") return shape;
  const braces = [r.subject, r.html, r.text].reduce((n: number, t) => n + (typeof t === "string" ? t.split("{{").length - 1 : 0), 0);
  if (braces > PLACEHOLDERS_MAX) return `an email may hold at most ${PLACEHOLDERS_MAX} placeholders ("{{") to check; this one has ${braces}`;
  const names = r.names ?? [];
  if (!Array.isArray(names) || names.length > CHECK_NAMES_MAX || names.some((n) => typeof n !== "string" || !OWN_NAME.test(n))) return `names is a list of up to ${CHECK_NAMES_MAX} plain names: a lowercase letter, then lowercase letters, digits or _, at most 40`;
  // Any text: an event the catalogue does not list is event.unknown.
  if (r.event !== undefined && (typeof r.event !== "string" || r.event === "" || r.event.length > 200)) return "event is the name of an event, such as <plugin>.<event>";
  if (r.purpose !== undefined && r.purpose !== "marketing" && r.purpose !== "transactional") return 'purpose is "marketing" or "transactional"';
  return { subject: r.subject, html: (r.html as string | undefined) ?? "", text: (r.text as string | undefined) ?? "", names: [...new Set(names as string[])], event: (r.event as string | undefined) ?? null, purpose: (r.purpose as "marketing" | "transactional" | undefined) ?? "transactional" };
}

// Where one event value sits in the html, for the plugin that fills it:
// "text", "href" or "src" (the whole quoted value), "path" (after a fixed
// http or https host in one, to be URL-encoded), or "bad" (no value goes
// there). `at`: where its "{{" starts in the html.
export type PlaceholderPlace = { at: number; placeholder: string; where: "text" | "href" | "src" | "path" | "bad" };
export type PlaceholderReport = { problems: PlaceholderProblem[]; places: PlaceholderPlace[] };

// What GATE.checkPlaceholders reports, given the event's row of the trigger
// catalogue as the kernel reads it (null: the catalogue does not list it for
// this plugin). `visitor`: whether a visitor can cause it. `places`: each
// event value of the html and where it sits, so the plugin fills it by the
// kernel's reading, never its own.
export function checkPlaceholders(req: CheckRequest, row: { data?: EventDataDecl; ownValues?: readonly string[] } | null, visitor: boolean): PlaceholderReport {
  const s: PlaceholderSources = { own: req.names, business: true, unsubscribe: true, ...(req.event ? { event: "value" as const } : {}) };
  const problems: PlaceholderProblem[] = [];
  for (const part of ["subject", "html", "text"] as const) {
    const t = req[part];
    if (!t) continue;
    for (const p of placeholderProblems(part, t, s, { marketing: req.purpose === "marketing", partial: true })) {
      // Each unknown placeholder on its own, so the plugin can name them.
      if (p.code === "unknown") for (const ph of unknownPlaceholders(part, t, s)) problems.push({ ...p, placeholder: ph });
      else problems.push(p);
    }
  }
  const places: PlaceholderPlace[] = [];
  if (req.event) {
    const uses = eventUsesOf([{ at: "", subject: req.subject, html: req.html, text: req.text }]);
    const partOf = (u: EventUse): PlaceholderPart => (u.subject ? "subject" : u.places.length ? "html" : "text");
    if (!row) for (const [name, u] of uses) problems.push({ part: partOf(u), code: "event.unknown", placeholder: `{{event.${name}}}`, message: `the event ${req.event} is not one this plugin's trigger may name now (GATE.triggers())` });
    else
      for (const p of eventPlaceProblems(uses, req.event, row.data, { own: row.ownValues, visitor, partial: true })) {
        const u = uses.get(p.name)!;
        problems.push({ part: p.code.includes("subject") ? "subject" : p.code === "event.url-text" || p.code === "event.address" || p.code === "place" ? "html" : partOf(u), code: p.code, placeholder: `{{event.${p.name}}}`, message: p.message });
      }
    for (const p of itemPlaces(req.html, EVENT_FIELD)) places.push({ at: p.at, placeholder: `{{event.${p.field}}}`, where: p.where === "bad" && p.partial === "path" ? "path" : p.where });
  }
  return { problems, places };
}

// --- the render -------------------------------------------------------------------

// Issue #428 (F-03): a contact's name may be what a visitor typed. A web
// address or a host name in it: "://", "www.", or a letter or digit, a dot
// and two lower-case letters (example.com). Lower case, so names written
// with a dot (J.Smith, Mary St.Clair, Dr.Ann Lee) pass; "evil.Com" passes
// too. The public form refuses a name by this rule (worker/kernel/forms.ts),
// and the catalog's email plugins keep an identical copy.
export function linkLike(s: string): boolean {
  return /:\/\/|www\./i.test(s) || /[\p{L}\p{N}]\.\p{Ll}{2,}/u.test(s);
}
// Looks like a person's name: letters, digits, spaces and . ' ’ - , only,
// and nothing link-like.
export function nameLike(s: string): boolean {
  return s.length <= 100 && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'\u2019-]*$/u.test(s) && !linkLike(s);
}

// Issue #442: a script address anywhere in a value: "javascript:" or
// "vbscript:", or "data:" with a media type ("data:text/html,...") or none
// ("data:,x", "data:;base64,..."), where a scheme can start (not after a
// letter, a digit, "+", "." or "-", so a control character before it does
// not hide it). Prose such as "Big data: trends" is not one.
export const SCRIPT_ADDRESS = /(?:java|vb)script\s*:|(?<![a-z0-9+.-])data\s*:\s*(?:[a-z]+\/[\w.+-]+|[;,])/i;

// A value as inert text: nothing with a script address, a leading scheme
// with a space before its colon, a leading "//", "\\", "/\" or "\/" (a
// browser reads a backslash in an address as "/") with a space between.
export function inertText(v: string): string {
  if (SCRIPT_ADDRESS.test(v)) return "";
  return v.replace(/^(\s*[a-z][a-z0-9+.-]*):(?=\S)/i, "$1 :").replace(/^(\s*)([\\/])([\\/])/, "$1$2 $3");
}

export const escapeHtml = (v: string): string => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

// Issue #477: a value the kernel puts in an email never reads as a
// placeholder afterwards (the email channel fills the footer's after this):
// in the html each "{" before another "{" becomes &#123; (shown the same),
// in a text part and a subject it is followed by a space.
export function quietBraces(v: string, html: boolean): string {
  // A "{" inside the value, and a "{" its edge could make with what is
  // next to it (another value, or the email's own text).
  return html ? v.replace(/\{(?=\{|$)|^\{/g, "&#123;") : v.replace(/^\{/, " {").replace(/\{(?=\{|$)/g, "{ ");
}
