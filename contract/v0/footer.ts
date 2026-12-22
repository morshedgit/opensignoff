// The email footer (issue #477, docs/kernel.md section 11): what the kernel
// adds to every email it sends, and the three placeholders an email uses to
// place those parts itself. Pure functions, shared by the kernel (the email
// channel, the asks that see a template) and the app (the approval card),
// with no Worker imports.
//
// - {{business.name}} and {{business.address}}: the business in Settings,
//   Business (the one frozen at the approval), as inert text. In the HTML
//   only in text (not in a tag, an attribute, a comment, script or style).
// - {{unsubscribe_url}}: the personal signed unsubscribe link, marketing email
//   only. In the HTML only as the whole quoted value of the first href of
//   an <a> (whatever form that first href takes) that shows some text; in
//   the text anywhere.
// - Each part is checked on its own (the HTML and the text): what it does
//   not place itself, the kernel adds as today's footer lines. An email that
//   places nothing gets today's footer exactly.
// - A placeholder anywhere else, {{unsubscribe_url}} in an email that is not
//   marketing, and {{unsubscribe_url}} when there is no working link, is left
//   out (an <a> whose link is left out loses its tags and keeps its text),
//   and does not count as placed.
// - The values are filled in one pass and never read again. An HTML part
//   with a start tag never closed (no ">", or a quote never closed) places
//   nothing (listHtmlProblem).
import { itemPlaces, listHtmlProblem, type ItemPlace } from "./flow.ts";

export type FooterBusiness = { readonly name: string; readonly address: string };

// One footer placeholder; its first group names it.
export const FOOTER_PLACEHOLDER = /\{\{\s*(unsubscribe_url|business\.name|business\.address)\s*\}\}/g;

// What the approval card shows where the personal unsubscribe link goes: the
// link is made for each person when the email is sent.
export const FOOTER_LINK_STANDIN = "[a link made for this person when the email is sent]";

// `link`: the personal unsubscribe address; null when there is no working
// link (or the email is not marketing); "standin" for the approval card.
export type FooterOptions = { readonly business: FooterBusiness; readonly marketing: boolean; readonly link: string | null | "standin" };

// Which parts an email part places itself.
export type FooterPlaced = { name: boolean; address: boolean; unsubscribe: boolean };

const NOTHING: FooterPlaced = { name: false, address: false, unsubscribe: false };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const consent = (name: string) => `You are getting this email because you agreed to hear from ${name}.`;

// The text footer for what the part does not place: "-- ", then the name
// and address lines, then (marketing) the consent and unsubscribe line.
// Null when there is nothing to add.
export function textFooter(o: FooterOptions, placed: FooterPlaced = NOTHING): string | null {
  const lines: string[] = [];
  if (!placed.name) lines.push(o.business.name);
  if (!placed.address) lines.push(o.business.address);
  if (o.marketing && !placed.unsubscribe) {
    if (lines.length) lines.push("");
    lines.push(
      o.link === "standin"
        ? `${consent(o.business.name)} To stop, open ${FOOTER_LINK_STANDIN}`
        : o.link
          ? `${consent(o.business.name)} To stop, open ${o.link}`
          : `${consent(o.business.name)} To stop, reply to this email and ask to unsubscribe.`,
    );
  }
  return lines.length ? ["-- ", ...lines].join("\n") : null;
}

// The text part as sent: the placeholders filled, then the footer for what
// it does not place.
export function footerText(text: string, o: FooterOptions): string {
  const placed = { ...NOTHING };
  const body = text.replace(FOOTER_PLACEHOLDER, (_m, which: string) => {
    if (which === "business.name") {
      placed.name = true;
      return o.business.name;
    }
    if (which === "business.address") {
      placed.address = true;
      return o.business.address;
    }
    if (!o.marketing || o.link === null) return "";
    placed.unsubscribe = true;
    return o.link === "standin" ? FOOTER_LINK_STANDIN : o.link;
  });
  const footer = textFooter(o, placed);
  return footer === null ? body : `${body}\n\n${footer}\n`;
}

// The HTML footer block for what the part does not place, or "".
export function htmlFooter(o: FooterOptions, placed: FooterPlaced = NOTHING): string {
  const b = o.business;
  const lines = [placed.name ? null : esc(b.name), placed.address ? null : esc(b.address)].filter((x) => x !== null);
  const stop =
    o.link === "standin"
      ? `To stop, <a>unsubscribe</a> ${esc(FOOTER_LINK_STANDIN)}.`
      : o.link
        ? `To stop, <a href="${esc(o.link)}">unsubscribe</a>.`
        : "To stop, reply to this email and ask to unsubscribe.";
  const parts = (lines.length ? `<p>${lines.join("<br>")}</p>` : "") + (o.marketing && !placed.unsubscribe ? `<p>${consent(esc(b.name))} ${stop}</p>` : "");
  return parts ? `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #ccc;font:13px/1.4 sans-serif;color:#555">${parts}</div>` : "";
}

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
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template"]);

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
    if (!tag[1] && RAW.has(name)) {
      const end = new RegExp(`</${name}(?=[\\s/>])`, "i").exec(html.slice(i));
      i = end ? i + end.index : n;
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
function linkProblem(html: string, p: ItemPlace): string | null {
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

// The placeholders of one HTML part and where each sits; null when the part
// is one the scan cannot read as a browser does (then none is placed).
function placesOf(html: string): Map<number, ItemPlace> | null {
  if (listHtmlProblem(html) || TEMPLATE.test(html)) return null;
  return new Map(itemPlaces(html, FOOTER_PLACEHOLDER).map((p) => [p.at, p]));
}

// The HTML part as sent: the placeholders filled, then the footer block for
// what it does not place, before the last </body> when there is one, else
// at the end.
export function footerHtml(html: string, o: FooterOptions): string {
  const placed = { ...NOTHING };
  const found = [...html.matchAll(FOOTER_PLACEHOLDER)];
  let out = html;
  if (found.length) {
    const places = placesOf(html) ?? new Map<number, ItemPlace>();
    type Edit = { from: number; to: number; text: string };
    const regions: Edit[] = [];
    // An <a> whose href is {{unsubscribe_url}}: its start tag rewritten as a
    // whole (any other placeholder in it left out), or dropped with its
    // first </a> when the link is left out.
    for (const p of places.values()) {
      if (p.field !== "unsubscribe_url" || linkProblem(html, p) !== null || regions.some((r) => r.from === p.tag!.from)) continue;
      const tag = p.tag!;
      const close = /<\/a(?=[\s/>])[^>]*>?/i.exec(html.slice(tag.to));
      const closeAt = close ? { from: tag.to + close.index, to: tag.to + close.index + close[0].length } : null;
      // The start tag with the link in its href and every other placeholder
      // in it left out.
      const inTag = (value: string) => {
        const t = html.slice(tag.from, tag.to);
        const local = p.at - tag.from;
        const len = found.find((m) => m.index === p.at)![0].length;
        return t.slice(0, local).replace(FOOTER_PLACEHOLDER, "") + value + t.slice(local + len).replace(FOOTER_PLACEHOLDER, "");
      };
      if (o.marketing && o.link !== null) {
        placed.unsubscribe = true;
        regions.push({ from: tag.from, to: tag.to, text: inTag(o.link === "standin" ? "" : esc(o.link).replace(/'/g, "&#39;")) });
        if (o.link === "standin") {
          const at = closeAt ? closeAt.to : tag.to;
          regions.push({ from: at, to: at, text: ` ${esc(FOOTER_LINK_STANDIN)}` });
        }
      } else {
        regions.push({ from: tag.from, to: tag.to, text: "" });
        if (closeAt) regions.push({ ...closeAt, text: "" });
      }
    }
    const within = (at: number) => regions.some((r) => at >= r.from && at < r.to);
    const edits: Edit[] = [...regions];
    for (const m of found) {
      const at = m.index!;
      if (within(at)) continue;
      const p = places.get(at);
      let text = "";
      if (p?.where === "text" && m[1] === "business.name") {
        placed.name = true;
        text = esc(o.business.name);
      } else if (p?.where === "text" && m[1] === "business.address") {
        placed.address = true;
        text = esc(o.business.address);
      }
      edits.push({ from: at, to: at + m[0].length, text });
    }
    // From the end, so each edit's place is still where it was found.
    for (const e of edits.sort((a, b) => b.from - a.from || b.to - a.to)) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  }
  const block = htmlFooter(o, placed);
  if (!block) return out;
  const at = out.toLowerCase().lastIndexOf("</body>");
  return at === -1 ? out + block : out.slice(0, at) + block + out.slice(at);
}

// What is wrong with where an email part places the footer placeholders, for
// an ask that sees the email before it goes (a flow's emails, a notice to
// the team). `part`: "subject" takes none; `marketing`: whether
// {{unsubscribe_url}} may be used at all. Each problem in plain words.
export function footerPlaceProblems(part: "subject" | "html" | "text", t: string, marketing: boolean): string[] {
  const found = [...t.matchAll(FOOTER_PLACEHOLDER)];
  if (!found.length) return [];
  if (part === "subject") return ["{{business.name}}, {{business.address}} and {{unsubscribe_url}} go in the html and the text, not the subject"];
  const out: string[] = [];
  if (!marketing && found.some((m) => m[1] === "unsubscribe_url")) out.push("{{unsubscribe_url}} is for marketing email only; this email carries no unsubscribe link");
  if (part === "html") {
    const unsafe = listHtmlProblem(t, "a footer placeholder") ?? (TEMPLATE.test(t) ? "an html part with a footer placeholder may not hold a <template> element" : null);
    if (unsafe) return [...out, unsafe];
    const places = placesOf(t)!;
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
