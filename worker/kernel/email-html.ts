// HTML email (docs/store.md section 6): the check of a template's HTML, its
// rendering with escaped values, and the document the kernel sends, with
// its footer after the template's HTML.
//
// The check is the page sanitizer's safe list (page-sanitizer.ts): no
// script, no style, no event handler, every element closed as a browser
// would build it. So nothing in the template can reach or hide what the
// kernel adds after it. Email has no public page to resolve against, so no
// image, no form and no relative link: links are absolute https: or mailto:.
import { checkPage, escAttr, escText } from "./page-sanitizer.ts";
import { renderTemplate, TemplateError, type MessageTemplate } from "../../src/shell/template.ts";

// Checked against a stand-in origin: a relative link resolves to it and is
// refused as not absolute.
const STAND_IN = "https://email.invalid";

export type EmailHtmlCheck = { ok: true; html: string } | { ok: false; problems: string[] };

function blankInTag(html: string): boolean {
  for (let at = html.indexOf("{{"); at !== -1; at = html.indexOf("{{", at + 2)) if (html.lastIndexOf("<", at) > html.lastIndexOf(">", at)) return true;
  return false;
}

export async function checkEmailHtml(html: string): Promise<EmailHtmlCheck> {
  const problems: string[] = [];
  const r = await checkPage({ html }, { publicOrigin: STAND_IN, path: "/" });
  if (!r.ok) return { ok: false, problems: r.problems.map((p) => p.message.replace(/\bpage\b/g, "email")) };
  // A blank inside a tag (an attribute) could change a link or an attribute
  // per person; blanks are for text only. Tested on the input (a link's
  // address is written out encoded) and on the sanitizer's output, where
  // every "<" and ">" inside an attribute value is escaped, so each "<" and
  // ">" left is a tag's own.
  if (blankInTag(html) || blankInTag(r.fragment)) problems.push("A blank ({{ ... }}) can only be in text, not inside a tag or an attribute.");
  if (r.assets.length) problems.push("An email cannot hold images yet.");
  if (r.forms.length) problems.push("An email cannot hold a form.");
  if (r.css) problems.push("An email cannot hold CSS.");
  for (const l of r.links) if (l.kind === "same-site") problems.push(`The link ${l.path} is not absolute; use a full https: address.`);
  if (problems.length) return { ok: false, problems };
  return { ok: true, html: r.fragment };
}

// The HTML for one person: the four blanks filled with the same values as
// the text version, each escaped. Throws TemplateError like renderTemplate.
export function renderEmailHtml(html: string, name: string | null, business: { name: string; address: string } | null): string {
  // Escaped as for an attribute too (quotes included), though the check
  // keeps blanks in text.
  const esc = (s: string | null) => (s === null ? null : escAttr(s));
  const t: MessageTemplate = { body: html };
  return renderTemplate(t, { contact: { name: esc(name) }, business: business ? { name: escAttr(business.name), address: escAttr(business.address) } : null, values: {} }).body;
}

// The whole HTML part as sent: the template's HTML, a rule, then the
// kernel's footer as HTML (the same lines as the text footer, the
// unsubscribe link as a link).
// `unsubscribeUrl` "standin": the approval card's view, where the link is
// made for each person when the email is sent.
export function emailDocument(bodyHtml: string, footer: { business: { name: string; address: string }; marketing: boolean; unsubscribeUrl: string | null | "standin" }): string {
  const b = footer.business;
  const lines = [`<p>${escText(b.name)}<br>${escText(b.address)}</p>`];
  if (footer.marketing) {
    lines.push(
      footer.unsubscribeUrl === "standin"
        ? `<p>You are getting this email because you agreed to hear from ${escText(b.name)}. To stop, <a>unsubscribe</a> [a link made for this person when the email is sent].</p>`
        : footer.unsubscribeUrl
        ? `<p>You are getting this email because you agreed to hear from ${escText(b.name)}. To stop, <a href="${escAttr(footer.unsubscribeUrl)}">unsubscribe</a>.</p>`
        : `<p>You are getting this email because you agreed to hear from ${escText(b.name)}. To stop, reply to this email and ask to unsubscribe.</p>`,
    );
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div>${bodyHtml}</div><hr><div>${lines.join("")}</div></body></html>`;
}

export { TemplateError };
