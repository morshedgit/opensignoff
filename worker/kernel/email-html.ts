// HTML email (docs/store.md section 6): the check of a template's HTML, its
// rendering with escaped values, and the document the kernel sends, with
// its footer after the template's HTML.
//
// The check is the page sanitizer's safe list (page-sanitizer.ts) in its
// email mode: no script, no <style> element, no event handler, every
// element closed as a browser would build it, so nothing in the template
// can reach what the kernel adds after it. Email mode adds inline
// `style` attributes (a declaration list that loads nothing), the old email
// attributes and <font color>. Email has no public page to resolve against,
// so no form and no relative link: links are absolute https: or mailto:.
// An image is an uploaded raster asset (`asset:<id>`), sent as its absolute
// public URL, https://<public origin>/_os/a/<id>. Styles cannot hide the
// footer: the kernel wraps the template in a box with overflow:hidden, so
// nothing in it (a zero height, a huge line, a float) can spill over the
// footer, and negative values are refused besides.
import { publicAssets } from "./assets.ts";
import type { KernelEnv } from "./env.ts";
import type { PageAsset } from "./page-check.ts";
import { acceptedOrigin, ASSET_PATH, checkPage, escAttr, escText } from "./page-sanitizer.ts";
import { renderTemplate, TemplateError, type MessageTemplate } from "../../src/shell/template.ts";

// Links are checked against a stand-in origin: a relative link resolves to
// it and is refused as not absolute.
const STAND_IN = "https://email.invalid";

// `html`: the template's HTML as the check wrote it out, images as
// asset:<id> (what a template stores; it checks back to itself). `sent`:
// the same with each image at its absolute public URL (what a campaign
// freezes and sends). `assets`: each image with the SHA-256 of its bytes.
// The workspace's public origin (PUBLIC_ORIGIN), as public-site.ts reads it.
function publicOrigin(env: Pick<KernelEnv, "PUBLIC_ORIGIN">): string | null {
  try {
    const u = new URL(env.PUBLIC_ORIGIN?.trim() ?? "");
    return acceptedOrigin(u) ? u.origin : null;
  } catch {
    return null;
  }
}

export type EmailHtmlCheck = { ok: true; html: string; sent: string; assets: PageAsset[] } | { ok: false; problems: string[] };

function blankInTag(html: string): boolean {
  for (let at = html.indexOf("{{"); at !== -1; at = html.indexOf("{{", at + 2)) if (html.lastIndexOf("<", at) > html.lastIndexOf(">", at)) return true;
  return false;
}

export async function checkEmailHtml(env: KernelEnv, html: string): Promise<EmailHtmlCheck> {
  const problems: string[] = [];
  const origin = publicOrigin(env);
  const r = await checkPage({ html }, { publicOrigin: STAND_IN, path: "/", email: { assetOrigin: origin ?? STAND_IN } });
  if (!r.ok) return { ok: false, problems: r.problems.map((p) => p.message.replace(/\bpage\b/g, "email")) };
  // A blank inside a tag (an attribute) could change a link or an attribute
  // per person; blanks are for text only. Tested on the input (a link's
  // address is written out encoded) and on the sanitizer's output, where
  // every "<" and ">" inside an attribute value is escaped, so each "<" and
  // ">" left is a tag's own.
  if (blankInTag(html) || blankInTag(r.fragment)) problems.push("A blank ({{ ... }}) can only be in text, not inside a tag or an attribute.");
  if (r.forms.length) problems.push("An email cannot hold a form.");
  if (r.css) problems.push("An email cannot hold CSS.");
  for (const l of r.links) if (l.kind === "same-site") problems.push(`The link ${l.path} is not absolute; use a full https: address.`);
  if (r.assets.length && !origin) problems.push("An email can show an uploaded image only once the public address of this workspace is configured (publicOrigin in deploy.local.json, docs/deploy.md): the image is sent as a link to it.");
  if (problems.length) return { ok: false, problems };
  const checked = await publicAssets(env, r.assets);
  if (checked.problems.length) return { ok: false, problems: checked.problems.map((p) => p.message) };
  return { ok: true, html: r.fragment, sent: r.body, assets: checked.assets };
}

// The approval card's frame of one email (api.ts): the document as sent,
// with each image's public URL swapped for `link(assetId)`, a signed link
// on the app (the images go public only on approval, and a sandboxed frame
// sends no session cookie). Its CSP allows those images and the inline
// styles, nothing else: no script, no other network, no same-origin.
const IMG_SRC = new RegExp(`(<img\\b[^>]*?\\ssrc=")[^"]*${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})"`, "g");
export async function emailFrame(document: string, imageBase: string, link: (assetId: string) => Promise<string>): Promise<{ body: string; csp: string }> {
  const links = new Map<string, string>();
  for (const m of document.matchAll(IMG_SRC)) if (!links.has(m[2])) links.set(m[2], await link(m[2]));
  const body = document.replace(IMG_SRC, (_m, head: string, id: string) => `${head}${escAttr(links.get(id)!)}"`);
  return { body, csp: `default-src 'none'; img-src ${imageBase}; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox` };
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
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div style="overflow:hidden">${bodyHtml}</div><hr><div>${lines.join("")}</div></body></html>`;
}

export { TemplateError };
