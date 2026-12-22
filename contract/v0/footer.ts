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
import { FOOTER_PLACEHOLDER, footerPlaces, linkProblem, type ItemPlace } from "./placeholders.ts";
// Issue #463: the placeholders and where they may go live in
// placeholders.ts, with the other sources; this module fills them.
export { FOOTER_PLACEHOLDER, footerPlaceProblems } from "./placeholders.ts";

export type FooterBusiness = { readonly name: string; readonly address: string };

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

// The HTML part as sent: the placeholders filled, then the footer block for
// what it does not place, before the last </body> when there is one, else
// at the end.
export function footerHtml(html: string, o: FooterOptions): string {
  const placed = { ...NOTHING };
  const found = [...html.matchAll(FOOTER_PLACEHOLDER)];
  let out = html;
  if (found.length) {
    const places = footerPlaces(html) ?? new Map<number, ItemPlace>();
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
