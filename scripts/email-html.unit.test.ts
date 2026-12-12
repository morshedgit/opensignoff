// Issue #234: HTML email with inline styles, the old email attributes and
// uploaded images (docs/store.md section 6). The check with no store: what
// is allowed, what is refused, and that a page still refuses all of it.
// scripts/store.test.ts runs the whole flow (an image from the store, the
// card's frame, the sent email, the image going public on approval).
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEmailHtml, emailFrame } from "../worker/kernel/email-html.ts";
import { checkPage } from "../worker/kernel/page-sanitizer.ts";

const env = {} as any;
const DESIGNED =
  '<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f1ee"><tbody><tr><td align="center" valign="top" style="padding: 24px 12px; background-color: #7a1f3d; color: #ffffff; font-family: Georgia, \'Times New Roman\', serif; font-size: 28px">Nail Studio</td></tr>' +
  '<tr><td style="padding:24px;font-family:Arial,sans-serif;line-height:1.5;color:rgb(34, 34, 34)"><p style="margin:0 0 16px">Hi {{ contact.firstName | there }},</p>' +
  '<p><a href="https://example.com/book" style="display:inline-block;padding:12px 20px;background:#7a1f3d;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold">Book now</a></p>' +
  '<p><font color="#7a1f3d">See you soon.</font></p></td></tr></tbody></table>';

async function refused(html: string, pattern: RegExp, e = env) {
  const r = await checkEmailHtml(e, html);
  assert.equal(r.ok, false, `should be refused: ${html}`);
  assert.match((r as { problems: string[] }).problems.join(" "), pattern);
}

test("a designed email is allowed: inline styles, bgcolor, align, cellpadding, <font color>, a styled link", async () => {
  const r = await checkEmailHtml(env, DESIGNED);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.match(r.html, /style="padding: 24px 12px; background-color: #7a1f3d;/);
  assert.match(r.html, /bgcolor="#f4f1ee"/);
  assert.match(r.html, /<font color="#7a1f3d">/);
  assert.match(r.html, /font-family: Georgia, 'Times New Roman', serif/);
  // The stored form checks back to itself, byte for byte.
  const again = await checkEmailHtml(env, r.html);
  assert.equal(again.ok && again.html, r.html);
});

test("a style that loads or runs anything is refused", async () => {
  await refused('<p style="background: url(https://example.com/x.png)">x</p>', /url\(\)/);
  await refused('<p style="background: url(\'asset:00000000-0000-4000-8000-000000000000\')">x</p>', /url\(\)/);
  await refused('<p style="background-image: image-set(\'x.png\' 1x)">x</p>', /not allowed/);
  await refused('<p style="width: expression(alert(1))">x</p>', /expression\(\)/);
  await refused('<p style="color: red; @import \'x\'">x</p>', /property: value/);
  await refused('<p style="color: \\72 ed">x</p>', /Backslash/);
  await refused('<p style="color: var(--x)">x</p>', /var\(\)/);
  await refused('<p style="width: calc(100% - 10px)">x</p>', /calc\(\)/);
  await refused('<p style="color: red !important">x</p>', /not allowed/);
  await refused('<p style="position: fixed">x</p>', /position is not allowed/);
  await refused('<p style="behavior: url(x.htc)">x</p>', /not allowed/);
  await refused('<p style="color: red {}">x</p>', /not allowed/);
});

test("a negative value is refused: it could pull the kernel's footer out of sight", async () => {
  await refused('<div style="margin-bottom: -2000px">x</div>', /Negative/);
});

test("text the approver cannot see is refused: display:none, zero sizes, height outside tables, a tall line-height", async () => {
  await refused('<div style="display: none">x</div>', /display: none/);
  await refused('<p style="font-size: 0">x</p>', /font-size: 0/);
  await refused('<p style="font-size:0px">x</p>', /font-size: 0/);
  await refused('<p style="line-height: 0">x</p>', /line-height: 0/);
  await refused('<div style="max-height: 0">x</div>', /max-height is not allowed/);
  await refused('<div style="height: 0">x</div>', /only on table, td, th and img/);
  await refused('<table><tbody><tr><td style="height:0">x</td></tr></tbody></table>', /height: 0/);
  await refused('<p style="line-height: 101px">x</p>', /at most 100px/);
  await refused('<p style="line-height: 4">x</p>', /at most 100px/);
  await refused('<p style="line-height: 50vh">x</p>', /at most 100px/);
  await refused('<p style="font: 0/0 serif">x</p>', /font is not allowed/);
  const ok = await checkEmailHtml(env, '<table style="height:200px"><tbody><tr><td style="height:40px;line-height:24px">x</td></tr></tbody></table><p style="line-height:1.5;display:block">y</p>');
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("a <style> block, an external image, a javascript: link and a blank in a style are refused", async () => {
  await refused("<style>p{color:red}</style><p>x</p>", /<style> is not allowed/);
  await refused('<p><img src="https://example.com/logo.png" alt="logo"></p>', /asset:<assetId>/);
  await refused('<p><a href="javascript:alert(1)">x</a></p>', /https:, mailto: or tel:/);
  await refused('<p style="color: {{ contact.name }}">x</p>', /only be in text|not allowed/);
  await refused('<p onclick="x()">x</p>', /onclick is not allowed/);
});

test("old attributes are checked: colours, numbers and keywords only", async () => {
  await refused('<table bgcolor="red;background:url(x)"><tbody><tr><td>x</td></tr></tbody></table>', /colour/);
  await refused('<table width="100px"><tbody><tr><td>x</td></tr></tbody></table>', /pixels or a percentage/);
  await refused('<table><tbody><tr><td valign="sideways">x</td></tr></tbody></table>', /valign must be/);
  await refused('<table cellpadding="-1"><tbody><tr><td>x</td></tr></tbody></table>', /whole number/);
});

test("an image needs the public address of the workspace", async () => {
  await refused('<p><img src="asset:00000000-0000-4000-8000-000000000000" alt="logo"></p>', /public address/);
});

test("a page still refuses style attributes, the email attributes and <font>", async () => {
  for (const html of ['<p style="color:red">x</p>', '<table bgcolor="#fff"><tbody><tr><td>x</td></tr></tbody></table>', '<p><font color="red">x</font></p>']) {
    const r = await checkPage({ html }, { publicOrigin: "https://example.com", path: "/" });
    assert.equal(r.ok, false, html);
  }
});

test("the card's frame swaps each image's public URL for a signed link, and its CSP allows those and inline styles only", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const doc = `<p>x</p><img src="https://example.com/_os/a/${id}" alt="logo"><p>https://example.com/_os/a/${id}</p>`;
  const f = await emailFrame(doc, "https://app.example.com/api/approvals/t/email-images/", async (a) => `/api/approvals/t/email-images/${a}?t=1.sig`);
  assert.match(f.body, new RegExp(`<img src="/api/approvals/t/email-images/${id}\\?t=1\\.sig" alt="logo">`));
  assert.match(f.body, new RegExp(`<p>https://example.com/_os/a/${id}</p>`), "text is left alone");
  assert.equal(f.csp, "default-src 'none'; img-src https://app.example.com/api/approvals/t/email-images/; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
});
