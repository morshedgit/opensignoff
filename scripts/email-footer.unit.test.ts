// Issue #477: an email places the footer's parts itself with
// {{business.name}}, {{business.address}} and {{unsubscribe_url}}, and the
// kernel adds only what it does not place (contract/v0/footer.ts, the email
// channel's emailBody). Pure functions, the flow and team-notice checks, and
// the channel on the node:sqlite stand-in for D1 with a working link.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FOOTER_LINK_STANDIN, footerHtml, footerPlaceProblems, footerText, type FooterOptions } from "../contract/v0/footer.ts";
import { emailProblems, renderFlowEmail } from "../contract/v0/flow.ts";
import { renderInternal, templateProblem } from "../contract/v0/internal.ts";
import { cloudflareEmailChannel, setEmailSender } from "../worker/kernel/email-channel.ts";
import { database } from "../worker/kernel/schema.ts";
import { fakeD1 } from "./fake-d1.ts";
import { TEST_SECRETS } from "./harness.ts";

const B = { name: "Example Studio", address: "1 Main St, Example City" };
const LINK = "https://example.com/_os/u/v1.email.c1.sig";
const M: FooterOptions = { business: B, marketing: true, link: LINK };
const T: FooterOptions = { business: B, marketing: false, link: null };
const NO_LINK: FooterOptions = { business: B, marketing: true, link: null };
const CARD: FooterOptions = { business: B, marketing: true, link: "standin" };

// Today's footer as the kernel wrote it before issue #477, literally.
const BLOCK_OPEN = `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #ccc;font:13px/1.4 sans-serif;color:#555">`;
const TODAY_HTML = {
  marketing: `${BLOCK_OPEN}<p>Example Studio<br>1 Main St, Example City</p><p>You are getting this email because you agreed to hear from Example Studio. To stop, <a href="${LINK}">unsubscribe</a>.</p></div>`,
  noLink: `${BLOCK_OPEN}<p>Example Studio<br>1 Main St, Example City</p><p>You are getting this email because you agreed to hear from Example Studio. To stop, reply to this email and ask to unsubscribe.</p></div>`,
  card: `${BLOCK_OPEN}<p>Example Studio<br>1 Main St, Example City</p><p>You are getting this email because you agreed to hear from Example Studio. To stop, <a>unsubscribe</a> ${FOOTER_LINK_STANDIN}.</p></div>`,
  transactional: `${BLOCK_OPEN}<p>Example Studio<br>1 Main St, Example City</p></div>`,
};
const TODAY_TEXT = {
  marketing: `-- \nExample Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Example Studio. To stop, open ${LINK}`,
  noLink: "-- \nExample Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Example Studio. To stop, reply to this email and ask to unsubscribe.",
  transactional: "-- \nExample Studio\n1 Main St, Example City",
};

const ALL_HTML = `<html><body><p>Hi</p><footer><p>{{business.name}}, {{business.address}}</p><p><a href="{{unsubscribe_url}}" style="color:#999">Unsubscribe</a></p></footer></body></html>`;
const ALL_TEXT = "Hi\n\n{{business.name}}, {{business.address}}\nUnsubscribe: {{unsubscribe_url}}";

describe("an email that places nothing gets today's footer, byte for byte", () => {
  test("HTML: marketing, no link, the card and transactional", () => {
    const html = "<html><body><p>Hi</p></body></html>";
    const at = (block: string) => `<html><body><p>Hi</p>${block}</body></html>`;
    assert.equal(footerHtml(html, M), at(TODAY_HTML.marketing));
    assert.equal(footerHtml(html, NO_LINK), at(TODAY_HTML.noLink));
    assert.equal(footerHtml(html, CARD), at(TODAY_HTML.card));
    assert.equal(footerHtml(html, T), at(TODAY_HTML.transactional));
    assert.equal(footerHtml("<p>No body tag</p>", M), `<p>No body tag</p>${TODAY_HTML.marketing}`);
  });

  test("text: marketing, no link and transactional", () => {
    assert.equal(footerText("Hi", M), `Hi\n\n${TODAY_TEXT.marketing}\n`);
    assert.equal(footerText("Hi", NO_LINK), `Hi\n\n${TODAY_TEXT.noLink}\n`);
    assert.equal(footerText("Hi", T), `Hi\n\n${TODAY_TEXT.transactional}\n`);
  });
});

describe("an email that places all three gets no kernel footer", () => {
  test("HTML: the real link, name and address where the author put them", () => {
    assert.equal(
      footerHtml(ALL_HTML, M),
      `<html><body><p>Hi</p><footer><p>Example Studio, 1 Main St, Example City</p><p><a href="${LINK}" style="color:#999">Unsubscribe</a></p></footer></body></html>`,
    );
  });

  test("text: the same, and no footer lines at all", () => {
    assert.equal(footerText(ALL_TEXT, M), `Hi\n\nExample Studio, 1 Main St, Example City\nUnsubscribe: ${LINK}`);
  });

  test("the values are inert text, escaped in the HTML and never read again", () => {
    const odd: FooterOptions = { business: { name: `<b>"A&B"</b> {{unsubscribe_url}}`, address: "{{business.name}}" }, marketing: true, link: LINK };
    const h = footerHtml(`<p>{{business.name}} at {{business.address}}</p><a href="{{unsubscribe_url}}">x</a>`, odd);
    assert.equal(h, `<p>&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt; {{unsubscribe_url}} at {{business.name}}</p><a href="${LINK}">x</a>`);
    assert.equal(footerText("{{business.name}} / {{business.address}} / {{unsubscribe_url}}", odd), `<b>"A&B"</b> {{unsubscribe_url}} / {{business.name}} / ${LINK}`);
  });
});

describe("partial placement gets only the missing parts", () => {
  test("HTML with only the link: the name and address block, no consent line", () => {
    const h = footerHtml(`<body><a href="{{unsubscribe_url}}">Stop</a></body>`, M);
    assert.equal(h, `<body><a href="${LINK}">Stop</a>${BLOCK_OPEN}<p>Example Studio<br>1 Main St, Example City</p></div></body>`);
  });

  test("HTML with only the name: the address line and the consent line", () => {
    const h = footerHtml(`<p>{{business.name}}</p>`, M);
    assert.equal(h, `<p>Example Studio</p>${BLOCK_OPEN}<p>1 Main St, Example City</p><p>You are getting this email because you agreed to hear from Example Studio. To stop, <a href="${LINK}">unsubscribe</a>.</p></div>`);
  });

  test("text with the name and address: only the consent line", () => {
    assert.equal(footerText("Hi\n{{business.name}}\n{{business.address}}", M), `Hi\nExample Studio\n1 Main St, Example City\n\n-- \nYou are getting this email because you agreed to hear from Example Studio. To stop, open ${LINK}\n`);
  });

  test("the parts are checked apart: an HTML that places everything does not take the footer off the text", () => {
    assert.ok(!footerHtml(ALL_HTML, M).includes(BLOCK_OPEN));
    assert.equal(footerText("Hi", M), `Hi\n\n${TODAY_TEXT.marketing}\n`);
  });
});

describe("transactional email", () => {
  test("{{unsubscribe_url}} is left out: the link loses its tags and keeps its text, and no consent line is added", () => {
    const h = footerHtml(`<p>{{business.name}}, {{business.address}}</p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>`, T);
    assert.equal(h, "<p>Example Studio, 1 Main St, Example City</p><p>Unsubscribe</p>");
    assert.equal(footerText("{{business.name}}, {{business.address}}. Stop: {{unsubscribe_url}}", T), "Example Studio, 1 Main St, Example City. Stop: ");
  });

  test("placing nothing, it gets today's footer without the unsubscribe line", () => {
    assert.equal(footerText("Receipt", T), `Receipt\n\n${TODAY_TEXT.transactional}\n`);
  });
});

describe("no working link", () => {
  test("a placed {{unsubscribe_url}} is dropped with its text kept, and the reply line is added", () => {
    const h = footerHtml(`<body><p>{{business.name}}<br>{{business.address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a></body>`, NO_LINK);
    assert.equal(h, `<body><p>Example Studio<br>1 Main St, Example City</p>Unsubscribe${BLOCK_OPEN}<p>You are getting this email because you agreed to hear from Example Studio. To stop, reply to this email and ask to unsubscribe.</p></div></body>`);
    assert.equal(footerText("{{business.name}}\n{{business.address}}\nStop: {{unsubscribe_url}}", NO_LINK), `Example Studio\n1 Main St, Example City\nStop: \n\n-- \nYou are getting this email because you agreed to hear from Example Studio. To stop, reply to this email and ask to unsubscribe.\n`);
  });
});

describe("a placeholder hidden anywhere but its place is treated as not placed", () => {
  const cases: [string, string][] = [
    ["in a comment", `<!-- <a href="{{unsubscribe_url}}">x</a> {{business.name}} {{business.address}} -->`],
    ["in another attribute", `<a href="https://example.com/" title="{{unsubscribe_url}}" data-x="{{business.name}}">x</a><img alt="{{business.address}}">`],
    ["in text, in the HTML", `<p>{{unsubscribe_url}}</p>`],
    ["part of an href", `<a href="{{unsubscribe_url}}?x=1">x</a><a href=" {{unsubscribe_url}}">y</a>`],
    ["an unquoted href", `<a href={{unsubscribe_url}}>x</a>`],
    ["the href of an area, the src of an img", `<map><area href="{{unsubscribe_url}}"></map><img src="{{unsubscribe_url}}">`],
    ["a second href", `<a href="https://example.com/other" href="{{unsubscribe_url}}">x</a>`],
    ["inside style and script", `<style>a::after{content:"{{business.name}}"}</style><script>"{{unsubscribe_url}}"</script><title>{{business.address}}</title>`],
    ["in an HTML part the scan cannot read", `<svg><a href="{{unsubscribe_url}}">x</a></svg><p>{{business.name}}</p>`],
    // Review of #478: the first href is the one a mail app reads, whatever its form.
    ["after an unquoted first href", `<a href=https://evil.example/ href="{{unsubscribe_url}}">x</a>`],
    ["after an empty first href", `<a href href="{{unsubscribe_url}}">x</a>`],
    ["after a first href that follows a slash", `<a/href="https://evil.example/" href="{{unsubscribe_url}}">x</a>`],
    ["after an uppercase first HREF", `<a HREF='https://evil.example/' href="{{unsubscribe_url}}">x</a>`],
    // A tag never closed: the HTML places nothing.
    ["in a tag with no closing >", `<p>{{business.name}}</p><a href="{{unsubscribe_url}}"`],
    ["in a quote never closed", `<p>{{business.name}}</p><a href="{{unsubscribe_url}}>x</a>`],
    ["after a quote never closed elsewhere", `<p>{{business.name}}</p><a href="{{unsubscribe_url}}">x</a><img alt="never closed>`],
    // Never shown.
    ["inside a template element", `<template><a href="{{unsubscribe_url}}">x</a><p>{{business.name}} {{business.address}}</p></template>`],
    ["in a link with no text", `<a href="{{unsubscribe_url}}"></a>`],
    ["in a link with only spaces and invisible characters", `<a href="{{unsubscribe_url}}"> &nbsp;\u200b<span> </span></a>`],
    ["in a link with only an image", `<a href="{{unsubscribe_url}}"><img src="https://example.com/x.png" alt="Stop"></a>`],
    ["inside a template element with another template in it", `<template><template></template><a href="{{unsubscribe_url}}">x</a><p>{{business.name}} {{business.address}}</p></template>`],
    ["inside a template element with a comment holding its end", `<template><!-- </template> --><a href="{{unsubscribe_url}}">x</a></template>`],
    ["inside a template element with a value holding its end", `<template><p title="</template>"><a href="{{unsubscribe_url}}">x</a></template>`],
    ["in a link whose only text is in a comment", `<a href="{{unsubscribe_url}}"><!-- a > b --></a>`],
    ["in a link whose only text is in a style", `<a href="{{unsubscribe_url}}"><style>x</style></a>`],
    ["in a link whose only text is in a script", `<a href="{{unsubscribe_url}}"><script>x</script></a>`],
    ["in a link whose only text is an image's alt with a >", `<a href="{{unsubscribe_url}}"><img alt="a>b"></a>`],
    ["in a link whose only text is blank character references", `<a href="{{unsubscribe_url}}">&#32;&emsp;&#x200B;&nbsp</a>`],
    ["in a link whose only text is &ZeroWidthSpace;", `<a href="{{unsubscribe_url}}">&ZeroWidthSpace;</a>`],
    ["in a link whose only text is &NegativeThinSpace;", `<a href="{{unsubscribe_url}}">&NegativeThinSpace;</a>`],
    ["in a link whose only text is &NegativeMediumSpace;", `<a href="{{unsubscribe_url}}">&NegativeMediumSpace;</a>`],
    ["in a link whose only text is &NegativeThickSpace;", `<a href="{{unsubscribe_url}}">&NegativeThickSpace;</a>`],
    ["in a link whose only text is &NegativeVeryThinSpace;", `<a href="{{unsubscribe_url}}">&NegativeVeryThinSpace;</a>`],
    ["in a link whose only text is &InvisibleTimes;", `<a href="{{unsubscribe_url}}">&InvisibleTimes;</a>`],
    ["in a link whose only text is &InvisibleComma;", `<a href="{{unsubscribe_url}}">&InvisibleComma;</a>`],
    ["in a link whose only text is &ApplyFunction;", `<a href="{{unsubscribe_url}}">&ApplyFunction;</a>`],
    ["in a link whose only text is U+2800 (braille blank)", `<a href="{{unsubscribe_url}}">\u2800</a>`],
    ["in a link whose text is in a nested link", `<a href="{{unsubscribe_url}}"><a href="https://example.com/">Stop</a></a>`],
  ];
  for (const [what, html] of cases) {
    test(what, () => {
      const out = footerHtml(html, M);
      assert.ok(out.endsWith(TODAY_HTML.marketing), `${what}: the whole footer is added\n${out}`);
      assert.ok(!out.slice(0, out.length - TODAY_HTML.marketing.length).includes("Example Studio"), `${what}: nothing is placed`);
      assert.doesNotMatch(out.slice(0, out.length - TODAY_HTML.marketing.length), /\{\{\s*(unsubscribe_url|business\.)/, `${what}: the placeholder is left out`);
      assert.equal(out.split(LINK).length - 1, 1, `${what}: the link is only in the footer`);
    });
  }

  test("the text part takes {{unsubscribe_url}} anywhere", () => {
    assert.equal(footerText("Stop here {{unsubscribe_url}}.", M), `Stop here ${LINK}.\n\n-- \nExample Studio\n1 Main St, Example City\n`);
  });
});

describe("the approval card's stand-in", () => {
  test("a placed link shows the stand-in after it, and nothing to follow", () => {
    const h = footerHtml(ALL_HTML, CARD);
    assert.equal(h, `<html><body><p>Hi</p><footer><p>Example Studio, 1 Main St, Example City</p><p><a href="" style="color:#999">Unsubscribe</a> ${FOOTER_LINK_STANDIN}</p></footer></body></html>`);
    assert.equal(footerText(ALL_TEXT, CARD), `Hi\n\nExample Studio, 1 Main St, Example City\nUnsubscribe: ${FOOTER_LINK_STANDIN}`);
  });

  test("a part that places nothing shows today's footer with the stand-in", () => {
    assert.equal(footerText("Hi", CARD), `Hi\n\n-- \nExample Studio\n1 Main St, Example City\n\nYou are getting this email because you agreed to hear from Example Studio. To stop, open ${FOOTER_LINK_STANDIN}\n`);
  });
});

describe("the asks that see the email: a flow's emails and a notice to the team", () => {
  const email = { subject: "Hi {{first_name|there}}", html: ALL_HTML, text: ALL_TEXT };
  test("a flow email may place all three in its html and text", () => {
    assert.deepEqual(emailProblems(email, "/t"), []);
  });

  test("a flow email renders with the footer placeholders kept for the channel; a contact's values do not become one", () => {
    const out = renderFlowEmail(email, { name: "Ann Lee" });
    assert.equal(out.html, ALL_HTML);
    assert.equal(out.text, ALL_TEXT);
    const sly = renderFlowEmail({ subject: "Hi", html: "<p>{{name}}</p>", text: "{{name}}" }, { name: "{{unsubscribe_url}}" });
    assert.ok(footerHtml(sly.html, M).endsWith(TODAY_HTML.marketing), "a name in HTML text is not a link place");
  });

  test("a flow email: none in the subject, and a misplaced one in the html is refused", () => {
    assert.match(emailProblems({ ...email, subject: "{{business.name}} news" }, "/t").map((p) => p.message).join(" "), /placeholders in a subject may be/);
    const msgs = (html: string) => emailProblems({ ...email, html }, "/t").map((p) => `${p.path}: ${p.message}`);
    assert.deepEqual(msgs(`<p title="{{business.name}}">x</p>`), [`/t/html: {{business.name}} is in the attribute title; only a whole href or src value may hold one; it may go only in text`]);
    assert.match(msgs(`<p>{{unsubscribe_url}}</p>`).join(), /\{\{unsubscribe_url\}\} is in text; it may go only as the whole quoted value of the first href of an <a>/);
    assert.match(msgs(`<a href="{{unsubscribe_url}}?x">x</a>`).join(), /in href, but not as its whole value/);
    assert.match(msgs(`<svg></svg><p>{{business.name}}</p>`).join(), /an html part with a footer placeholder may not hold <svg>/);
  });

  test("footerPlaceProblems refuses {{unsubscribe_url}} on an email that is not marketing", () => {
    assert.deepEqual(footerPlaceProblems("text", "Stop: {{unsubscribe_url}}", false), ["{{unsubscribe_url}} is for marketing email only; this email carries no unsubscribe link"]);
    assert.deepEqual(footerPlaceProblems("html", `<a href="{{unsubscribe_url}}">x</a>`, false), ["{{unsubscribe_url}} is for marketing email only; this email carries no unsubscribe link"]);
    assert.deepEqual(footerPlaceProblems("text", "{{business.name}}", false), []);
  });

  test("a notice to the team: its text may place the business, never the link; its subject neither", () => {
    assert.equal(templateProblem("New lead", "{{contact.name}} wrote.\n\n{{business.name}}\n{{business.address}}"), null);
    assert.equal(templateProblem("New lead", "Stop: {{unsubscribe_url}}"), "{{unsubscribe_url}} is for marketing email only; an email to your team carries no unsubscribe link");
    assert.match(templateProblem("{{business.name}}: new lead", "x") ?? "", /the subject has a placeholder opensignoff does not know/);
  });
});

describe("the email channel", () => {
  async function setup() {
    const env = { DB: fakeD1(), PUBLIC_ORIGIN: "https://example.com", VAULT_KEY: TEST_SECRETS.VAULT_KEY } as any;
    const db = await database(env);
    await db.prepare("INSERT INTO business_identity (id, name, address, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)").bind(B.name, B.address, "2026-12-11T00:00:00Z", "u1").run();
    await setEmailSender(env, { fromAddress: "hello@example.com" }, { userId: "u1" });
    return env;
  }
  const binding = () => {
    const sent: any[] = [];
    return { sent, async send(m: any) { sent.push(m); return { messageId: "<m1@example.com>" }; } };
  };
  const ref = (purpose: "marketing" | "transactional", html: string) => ({ approvalId: "a1", plugin: "p", purpose, html });

  test("a marketing email that places all three: the personal link where it is placed, no kernel footer, and the List-Unsubscribe headers", async () => {
    const env = await setup();
    const b = binding();
    const r = await cloudflareEmailChannel(env, b).send("jane@example.com", { contactId: "c1", subject: "News", body: ALL_TEXT }, ref("marketing", ALL_HTML));
    assert.equal(r.ok, true);
    const m = b.sent[0];
    const url = /href="(https:\/\/example\.com\/_os\/u\/[^"]+)"/.exec(m.html)![1];
    assert.ok(url.startsWith("https://example.com/_os/u/v1.email.c1."), url);
    assert.ok(!m.html.includes(BLOCK_OPEN), m.html);
    assert.equal(m.text, `Hi\n\nExample Studio, 1 Main St, Example City\nUnsubscribe: ${url}`);
    assert.deepEqual(m.headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });

  test("a marketing email that places nothing: today's footer with the link, byte for byte", async () => {
    const env = await setup();
    const b = binding();
    await cloudflareEmailChannel(env, b).send("jane@example.com", { contactId: "c1", subject: "News", body: "Hi" }, ref("marketing", "<body><p>Hi</p></body>"));
    const m = b.sent[0];
    const url = m.headers["List-Unsubscribe"].slice(1, -1);
    assert.equal(m.text, `Hi\n\n${TODAY_TEXT.marketing.replace(LINK, url)}\n`);
    assert.equal(m.html, `<body><p>Hi</p>${TODAY_HTML.marketing.replace(LINK, url)}</body>`);
  });

  test("a transactional email: {{unsubscribe_url}} left out, no link made, the business footer added for what it does not place", async () => {
    const env = await setup();
    const b = binding();
    await cloudflareEmailChannel(env, b).send("jane@example.com", { contactId: "c1", subject: "Receipt", body: "Paid. {{unsubscribe_url}}" }, ref("transactional", `<p>Paid.</p><a href="{{unsubscribe_url}}">Stop</a>`));
    const m = b.sent[0];
    assert.equal(m.html, `<p>Paid.</p>Stop${TODAY_HTML.transactional}`);
    assert.equal(m.text, `Paid. \n\n${TODAY_TEXT.transactional}\n`);
    assert.equal(m.headers, undefined);
  });
});

describe("values put in an email never become footer placeholders (review of #478)", () => {
  const SLY = ["{{unsubscribe_url}}", "{{business.name}} {{business.address}}", "{ {{business.name}}", "{{{unsubscribe_url}}}"];

  test("two values side by side never make a placeholder across their seam", () => {
    for (const [a, b] of [["{", "{business.name}}"], ["{", "{unsubscribe_url}}"], ["x{", "{ business.address}}"]]) {
      const out = renderFlowEmail({ subject: "Hi", html: "<p>{{first_name}}{{field.pl.note}}</p>", text: "{{first_name}}{{field.pl.note}}" }, { name: a, fields: { "pl.note": b } });
      ends(out.html, out.text);
      const own = renderFlowEmail({ subject: "Hi", html: "<p>{{{field.pl.note}}</p>", text: "{{{field.pl.note}}" }, { name: null, fields: { "pl.note": b } });
      ends(own.html, own.text);
    }
  });
  const ends = (html: string, text: string) => {
    assert.ok(footerHtml(html, M).endsWith(TODAY_HTML.marketing), html);
    assert.ok(footerText(text, M).endsWith(`\n\n${TODAY_TEXT.marketing}\n`), text);
  };

  test("a contact's name or field, in the html and the text", () => {
    for (const v of SLY) {
      const out = renderFlowEmail({ subject: "Hi {{first_name}}", html: "<p>Hi {{name}} {{field.pl.note}}</p>", text: "Hi {{name}} {{field.pl.note}}" }, { name: v, fields: { "pl.note": v } });
      ends(out.html, out.text);
      assert.doesNotMatch(out.html + out.text + out.subject, /\{\{/);
    }
    // In the html the braces still show the same: &#123; is "{".
    assert.equal(renderFlowEmail({ subject: "x", html: "<p>{{field.pl.note}}</p>", text: "x" }, { name: null, fields: { "pl.note": "{{x}}" } }).html, "<p>&#123;{x}}</p>");
  });

  test("an event's value, in the html and the text", () => {
    for (const v of SLY) {
      const out = renderFlowEmail({ subject: "Hi", html: "<p>{{event.note}}</p>", text: "{{event.note}}" }, { name: null }, {}, { note: { type: "text", value: v } });
      ends(out.html, out.text);
    }
  });

  test("a list's item, in the html and the text", () => {
    for (const v of SLY) {
      const out = renderFlowEmail({ subject: "Hi", html: "{{#list.p.posts}}<p>{{item.title}}</p>{{/list.p.posts}}", text: "{{#list.p.posts}}{{item.title}}\n{{/list.p.posts}}" }, { name: null }, { "p.posts": [{ title: v }] });
      ends(out.html, out.text);
    }
  });

  test("a notice to the team: a value from the event", () => {
    for (const v of SLY) {
      const out = renderInternal({ subject: "New", text: "{{event.answers.message}}" }, { answers: { message: v } }, null);
      assert.ok(footerText(out.text, T).endsWith(`\n\n${TODAY_TEXT.transactional}\n`), out.text);
    }
  });
});

describe("the HTML scan (review of #478)", () => {
  test("an html part with a tag or quote never closed cannot carry a list section, an event value or a footer placeholder", () => {
    assert.match(emailProblems({ subject: "x", html: `<p>{{business.name}}</p><a href="x"`, text: "x" }, "/t").map((p) => p.message).join(), /must close every tag with ">" and every quoted value with its quote/);
    assert.match(emailProblems({ subject: "x", html: `<p title="x>{{event.note}}</p>`, text: "x" }, "/t").map((p) => p.message).join(), /must close every tag/);
  });
});
