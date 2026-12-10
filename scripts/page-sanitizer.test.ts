// The kernel's page sanitizer and serializer (issue #75, docs/public.md
// section 5), run in workerd: a small test Worker
// (scripts/fixtures/page-worker.jsonc) calls worker/kernel/page-sanitizer.ts
// with workerd's own URL parser, and shows what HTMLRewriter reports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { OS_FORMS_CSS, type PageInput, type PageOk, type PageResult } from "../worker/kernel/page-sanitizer.ts";

const ORIGIN = "https://example.com";
const OPTS = { publicOrigin: ORIGIN, path: "/holidays" };
const A1 = "0b0e2c4a-1111-4222-8333-944455566677";
const A2 = "0b0e2c4a-1111-4222-8333-944455566678";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let url: URL;

before(async () => {
  worker = await unstable_startWorker({
    config: fileURLToPath(new URL("./fixtures/page-worker.jsonc", import.meta.url)),
    dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, watch: false, persist: false, logLevel: "warn" },
  } as Parameters<typeof unstable_startWorker>[0]);
  await worker.ready;
  url = await worker.url;
});
after(async () => {
  await worker?.dispose();
});

async function checkMany(inputs: PageInput[], opts = OPTS): Promise<PageResult[]> {
  const res = await fetch(new URL("/check", url), { method: "POST", body: JSON.stringify(inputs.map((input) => ({ input, opts }))) });
  assert.equal(res.status, 200);
  return res.json() as Promise<PageResult[]>;
}
const check = async (input: PageInput) => (await checkMany([input]))[0];
async function ok(input: PageInput): Promise<PageOk> {
  const r = await check(input);
  assert.ok(r.ok, `expected a pass for ${JSON.stringify(input)}, got ${JSON.stringify(!r.ok && r.problems)}`);
  return r;
}
// Every input must be refused, and with the given problem code.
async function refusedAll(inputs: PageInput[], code: string | RegExp, message?: RegExp) {
  const results = await checkMany(inputs);
  results.forEach((r, i) => {
    const label = JSON.stringify(inputs[i]);
    assert.ok(!r.ok, `expected a refusal for ${label}`);
    const hit = r.problems.find((p) => (typeof code === "string" ? p.code === code : code.test(p.code)) && (!message || message.test(p.message)));
    assert.ok(hit, `expected ${code}${message ? ` ${message}` : ""} for ${label}, got ${JSON.stringify(r.problems)}`);
    assert.ok(r.problems.every((p) => typeof p.where === "string" && p.where !== ""), "every problem says where");
  });
}
const html = (h: string) => ({ html: h });
const css = (c: string) => ({ html: "<p>x</p>", css: c });

// --- The parser choice -------------------------------------------------------

test("HTMLRewriter cannot report what the allowlist must refuse, so the kernel uses its own tokenizer", async () => {
  const events = async (h: string) => (await (await fetch(new URL("/rewriter", url), { method: "POST", body: h })).json()) as string[];
  // Comments and doctype are reported (docs/public.md section 12 point 4) ...
  assert.deepEqual(await events("<p>a<!-- c -->b</p>"), ["start p", 'text "a"', 'comment " c "', 'text "b"', "end p"]);
  assert.deepEqual(await events("<p>x</p><!DOCTYPE html>"), ["start p", 'text "x"', "end p", "doctype html"]);
  // ... but a stray end tag produces no event at all,
  assert.deepEqual(await events("</div><p>x</p>"), ["start p", 'text "x"', "end p"]);
  // misnested end tags are reported under the wrong name, and </i> not at all,
  assert.deepEqual(await events("<b><i>x</b></i>"), ["start b", "start i", 'text "x"', "end b", "end b"]);
  // an unclosed element reports nothing,
  assert.deepEqual(await events("<p>open"), ["start p", 'text "open"']);
  // and character references reach the handlers undecoded.
  assert.deepEqual(await events('<a href="java&#x09;script:x">&lt;</a>'), ['start a href="java&#x09;script:x"', 'text "&lt;"', "end a"]);
});

// --- A page that passes ---------------------------------------------------------

test("a page using every allowed element and attribute passes, and the kernel writes it in its own form", async () => {
  const fragment =
    `<header id="top" class="hero  big" lang="en" dir="ltr" title="Hi"><h1>Holiday <em>offers</em></h1><nav><a href="/">Home</a></nav></header>` +
    `<main><section><article><h2>A</h2><h3>B</h3><h4>C</h4><h5>D</h5><h6>E</h6>` +
    `<p><strong>s</strong><b>b</b><i>i</i><u>u</u><s>s</s><small>sm</small><mark>m</mark><sub>1</sub><sup>2</sup>` +
    `<abbr title="as soon as possible">ASAP</abbr><q>q</q><cite>c</cite><code>x &lt; y</code><br><span>sp</span>` +
    `<time datetime="2026-12-24">Dec 24</time><img src="asset:${A1}" alt="nails" width="40" height="30"></p>` +
    `<blockquote><p>quote</p></blockquote><pre>a\n  b</pre><hr><ul><li>one</li></ul><ol><li>two</li></ol>` +
    `<dl><dt>t</dt><dd>d</dd></dl><figure><img src="asset:${A2}" alt=""><figcaption>cap</figcaption></figure>` +
    `<table><caption>Prices</caption><thead><tr><th scope="col">Item</th></tr></thead><tbody><tr><td colspan="1" rowspan="1">Nails</td></tr></tbody><tfoot><tr><td>end</td></tr></tfoot></table>` +
    `<details open><summary>More</summary><div><os-form ref="signup"></os-form></div></details>` +
    `<aside><address>1 Main St</address></aside></article></section></main>` +
    `<footer><a href="https://evil.test/x">out</a> <a href="mailto:hi@example.com">mail</a> <a href="tel:+15551234567">call</a></footer>`;
  const r = await ok({ html: fragment, title: "Holiday offers", description: "Nails & more", css: `.hero{background:url(asset:${A1})}` });
  // Class whitespace collapses, `open` is written without a value; nothing else changes.
  assert.equal(r.fragment, fragment.replace('class="hero  big"', 'class="hero big"'));
  assert.deepEqual(r.assets, [A1, A2]);
  assert.deepEqual(r.forms, ["signup"]);
  assert.deepEqual(r.offSiteHosts, ["evil.test"]);
  assert.deepEqual(r.links, [
    { kind: "same-site", path: "/" },
    { kind: "off-site", url: "https://evil.test/x", host: "evil.test" },
    { kind: "mailto", url: "mailto:hi@example.com" },
    { kind: "tel", url: "tel:+15551234567" },
  ]);
  // The served document: images on the kernel's asset path, off-site links with rel.
  assert.ok(r.document.includes(`<img src="/_os/a/${A1}" alt="nails" width="40" height="30">`));
  assert.ok(r.document.includes(`<a href="https://evil.test/x" rel="noopener noreferrer">out</a>`));
  assert.ok(r.document.includes(`<a href="/">Home</a>`));
  assert.ok(!r.document.includes("asset:"));
  assert.ok(r.style.includes(`.hero{background:url(/_os/a/${A1})}`));
  assert.equal(r.css, `.hero{background:url(asset:${A1})}`);
});

test("the document has the layout of section 5 and the style hash covers the whole <style> text", async () => {
  const r = await ok({ html: "<p>Hi</p>", title: "T <1>", description: 'D "q"', css: "p{color:red}" });
  const style = "@layer os-forms, os-base, plugin;\n@layer os-forms {" + OS_FORMS_CSS + "}\n@layer os-base {*,*::before,*::after{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;line-height:1.5}img{max-width:100%;height:auto}}\n@layer plugin {\np{color:red}\n}\n";
  assert.equal(r.style, style);
  assert.equal(
    r.document,
    "<!DOCTYPE html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
      "<title>T &lt;1&gt;</title>\n<meta name=\"description\" content=\"D &quot;q&quot;\">\n" +
      `<style>${style}</style>\n</head>\n<body>\n<p>Hi</p>\n</body>\n</html>\n`,
  );
  assert.equal(r.styleHash, `'sha256-${createHash("sha256").update(style).digest("base64")}'`);
  const bare = await ok({ html: "<p>Hi</p>" });
  assert.ok(bare.document.includes("<title></title>\n<style>"), "no title gives an empty one and no description meta");
});

// --- Refused elements and attributes ---------------------------------------------

test("every element outside the allowlist is refused", async () => {
  const refused = [
    "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "param", "form", "input", "button",
    "select", "option", "optgroup", "textarea", "label", "fieldset", "legend", "output", "datalist", "base", "meta", "link",
    "svg", "math", "template", "noscript", "noembed", "noframes", "video", "audio", "source", "track", "picture",
    "canvas", "map", "area", "html", "head", "body", "title", "plaintext", "xmp", "listing", "image", "marquee",
    "dialog", "slot", "portal", "search", "menu", "center", "font", "wbr", "del", "ins", "colgroup", "col", "os-anything", "x-widget",
  ];
  await refusedAll(refused.map((t) => html(`<div><${t}></${t}></div>`)), "page.element", /is not allowed/);
});

test("every attribute outside the allowlist is refused, and allowed ones only on their elements", async () => {
  const cases = [
    `<p style="color:red">x</p>`, `<p onclick="x()">x</p>`, `<img src="asset:${A1}" onerror="x()">`, `<p ONLOAD="x()">x</p>`,
    `<a href="/" target="_blank">x</a>`, `<img src="asset:${A1}" srcset="a.png 2x">`, `<p data-x="1">x</p>`, `<a href="/" rel="opener">x</a>`,
    `<div href="/">x</div>`, `<a src="asset:${A1}">x</a>`, `<div open>x</div>`, `<p alt="x">x</p>`, `<div ref="signup">x</div>`,
    `<div colspan="2">x</div>`, `<p datetime="2026">x</p>`, `<table><tbody><tr><td scope="row">x</td></tr></tbody></table>`,
    `<p xmlns="x">x</p>`, `<p formaction="/x">x</p>`, `<os-form ref="signup" class="x"></os-form>`, `<p tabindex="1">x</p>`,
    `<p hidden>x</p>`, `<p contenteditable>x</p>`, `<p is="x">x</p>`, `<p popover>x</p>`, `<p autofocus>x</p>`,
  ];
  await refusedAll(cases.map(html), "page.attribute", /not allowed|control/);
  await refusedAll([html(`<p class="a" class="b">x</p>`)], "page.attribute", /twice/);
  await refusedAll([html(`<img alt="x">`), html(`<os-form></os-form>`)], "page.attribute", /needs/);
});

test("class and id are letters, digits, - and _, and os- is reserved", async () => {
  await refusedAll([html(`<p class="os-form">x</p>`), html(`<p class="a OS-x">x</p>`), html(`<p class="a.b">x</p>`), html(`<p class="">x</p>`), html(`<p class="é">x</p>`)], "page.class");
  await refusedAll([html(`<p id="os-x">x</p>`), html(`<p id="a b">x</p>`), html(`<p id="">x</p>`)], "page.id");
  await refusedAll([html(`<os-form ref="Sign Up"></os-form>`), html(`<os-form ref="1signup"></os-form>`), html(`<os-form ref="${"a".repeat(41)}"></os-form>`)], "page.form");
});

// --- javascript: and other schemes ---------------------------------------------------

test("javascript: is refused in every spelling, by the scheme it resolves to", async () => {
  const spellings = [
    "javascript:alert(1)", "JAVASCRIPT:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "\tjavascript:alert(1)",
    "\njavascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "java&#x09;script:alert(1)", "java&#9;script:alert(1)",
    "java&Tab;script:alert(1)", "java&NewLine;script:alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)",
    "&#X6a;avascript:alert(1)", "&#0000106;avascript:alert(1)", "javascript&colon;alert(1)", "javascript&#58;alert(1)",
    "javascript&#x3a;alert(1)", "  JAVA&#x09;SCRIPT&colon;alert(1)",
  ];
  await refusedAll(spellings.map((h) => html(`<a href="${h}">x</a>`)), "page.href", /resolves to javascript:/);
  // Unquoted and single-quoted values too.
  await refusedAll([html(`<a href=javascript:alert(1)>x</a>`), html(`<a href='javascript:alert(1)'>x</a>`)], "page.href", /javascript:/);
  // Spellings a browser might read differently are refused before resolution.
  await refusedAll([html(`<a href="&#106avascript:alert(1)">x</a>`), html(`<a href="java&tab;script:x">x</a>`), html(`<a href="&#0;javascript:x">x</a>`)], "page.entity");
});

test("schemes other than https:, mailto: and tel: are refused", async () => {
  const hrefs = ["data:text/html,<p>x</p>", "vbscript:x", "http://example.com/", "http://evil.test/", "blob:https://example.com/x", "file:///etc/passwd", "ftp://evil.test/", "ws://evil.test/", "about:blank", "x-custom:1"];
  await refusedAll(hrefs.map((h) => html(`<a href="${h.replace(/</g, "&lt;").replace(/>/g, "&gt;")}">x</a>`)), "page.href", /https:, mailto: or tel:/);
});

// --- Links by their resolved URL ---------------------------------------------------------

test("links are classified and served by their resolved URL", async () => {
  const cases: [string, unknown, string][] = [
    // [plugin's href, the link listed, the href served]
    ["/\\evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["/\t/evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["/&#x09;/evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["/&Tab;/evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["&#x2F;&#x2F;evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["&sol;&sol;evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["&#47;&bsol;evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["//evil.test/x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["\\\\evil.test\\x", { kind: "off-site", url: "https://evil.test/x", host: "evil.test" }, "https://evil.test/x"],
    ["HTTPS://EVIL.TEST:8443/a", { kind: "off-site", url: "https://evil.test:8443/a", host: "evil.test:8443" }, "https://evil.test:8443/a"],
    ["https://www.example.com/", { kind: "off-site", url: "https://www.example.com/", host: "www.example.com" }, "https://www.example.com/"],
    ["https:evil.test/x", { kind: "same-site", path: "/evil.test/x" }, "/evil.test/x"],
    ["pricing", { kind: "same-site", path: "/pricing" }, "/pricing"],
    ["#top", { kind: "same-site", path: "/holidays#top" }, "/holidays#top"],
    ["", { kind: "same-site", path: "/holidays" }, "/holidays"],
    ["https://EXAMPLE.com:443/a/../b?q=1&amp;r=2#h", { kind: "same-site", path: "/b?q=1&r=2#h" }, "/b?q=1&amp;r=2#h"],
    ["mailto:Hi@Example.com?subject=Hi%20there", { kind: "mailto", url: "mailto:Hi@Example.com?subject=Hi%20there" }, "mailto:Hi@Example.com?subject=Hi%20there"],
    ["tel:+1 555", { kind: "tel", url: "tel:+1 555" }, "tel:+1 555"],
  ];
  const results = await checkMany(cases.map(([h]) => html(`<a href="${h}">x</a>`)));
  results.forEach((r, i) => {
    const [href, link, served] = cases[i];
    assert.ok(r.ok, `${JSON.stringify(href)}: ${JSON.stringify(!r.ok && r.problems)}`);
    assert.deepEqual(r.links, [link], JSON.stringify(href));
    const rel = (link as { kind: string }).kind === "off-site" ? ' rel="noopener noreferrer"' : "";
    assert.equal(r.fragment, `<a href="${served}">x</a>`, JSON.stringify(href));
    assert.ok(r.document.includes(`<a href="${served}"${rel}>x</a>`), JSON.stringify(href));
    if ((link as { kind: string }).kind === "off-site") assert.deepEqual(r.offSiteHosts, [(link as { host: string }).host]);
  });
});

test("a link with a username or password is refused, and so is a same-site path that would name another host", async () => {
  await refusedAll(
    [html(`<a href="https://example.com@evil.test/">x</a>`), html(`<a href="https://user:pw@example.com/">x</a>`), html(`<a href="//example.com@evil.test/">x</a>`), html(`<a href="https://example.com&#64;evil.test/">x</a>`)],
    "page.href",
    /username or password/,
  );
  const r = await check(html(`<a href="https://example.com@evil.test/">x</a>`));
  assert.ok(!r.ok && /host evil\.test/.test(r.problems[0].message));
  // Served as the path //evil.test/x, these would go to evil.test.
  await refusedAll([html(`<a href="https://example.com//evil.test/x">x</a>`), html(`<a href="/.//evil.test/x">x</a>`), html(`<a href="/a/..//evil.test/x">x</a>`)], "page.href", /cannot be written safely/);
  await refusedAll([html(`<a href="https://[::1">x</a>`), html(`<a href="https://exa mple.com/">x</a>`)], "page.href", /not a valid URL/);
});

test("images are uploaded assets only", async () => {
  const r = await ok(html(`<img src="asset:${A1}" alt="a"><img src="asset:${A1}" alt="b">`));
  assert.deepEqual(r.assets, [A1]);
  assert.ok(r.document.includes(`<img src="/_os/a/${A1}" alt="a"><img src="/_os/a/${A1}" alt="b">`));
  await refusedAll(
    [`https://evil.test/a.png`, `/_os/a/${A1}`, `asset:not-an-id`, `asset:${A1.toUpperCase()}`, `data:image/png;base64,AAAA`, `//evil.test/a.png`, ` asset:${A1}`, `asset&colon;${A1}x`].map((s) => html(`<img src="${s}">`)),
    "page.src",
  );
});

// --- Comments, mismatched tags and parser tricks ----------------------------------------

test("comments, doctypes, CDATA and processing instructions are refused", async () => {
  await refusedAll([html("<p>a<!-- x -->b</p>"), html("<!---->"), html("<!-->"), html("<p>x</p><!-- never closed"), html("<!--><script>alert(1)</script>-->")], "page.comment");
  await refusedAll([html("<!DOCTYPE html><p>x</p>"), html("<p>x</p><!doctype html>")], "page.doctype");
  await refusedAll([html("<![CDATA[x]]>"), html("<?xml version='1.0'?><p>x</p>"), html("<!ELEMENT x>")], "page.markup");
});

test("mismatched, stray, unclosed and self-closed tags are refused, never repaired", async () => {
  await refusedAll([html("<b><i>x</b></i>"), html("</div><p>x</p>"), html("<p>x</div>"), html("<div><p>x</div></p>")], "page.mismatch");
  await refusedAll([html("<p>never closed"), html("<div><span>x</span>")], "page.unclosed");
  await refusedAll([html("<div/>"), html("<p/>x"), html("<a href='/'/>x"), html("x</br>"), html("<img src='asset:" + A1 + "'></img>")], "page.markup");
  await refusedAll([html("<p>a < b</p>"), html("<p>1 <3</p>"), html("<p>x</p foo>"), html(`<p class="a"id="b">x</p>`), html(`<p <q>x</p>`), html(`<p class="x>y</p>`)], "page.markup");
  await refusedAll([html("<p>Tom &copy Jerry</p>"), html("<p>&notit;</p>"), html("<p>&unknown;</p>"), html("<p>&#x110000;</p>"), html("<p>&#xD800;</p>"), html("<p>&#128;</p>")], "page.entity");
  await refusedAll([html("<p>a\u0000b</p>"), html("<p>a\u0007b</p>"), html("<p>a\u0085b</p>")], "page.text");
  // What a browser accepts and the kernel writes in one canonical form.
  const r = await ok(html(`<P CLASS=x>a & b &amp; c &gt; d &nbsp;e "f" 'g'</P ><BR/><a href='/x' title=it&apos;s>y</a>`));
  assert.equal(r.fragment, `<p class="x">a &amp; b &amp; c &gt; d  e "f" 'g'</p><br><a href="/x" title="it's">y</a>`);
});

test("parser tricks: nested forms, noscript, raw text and foreign content are refused", async () => {
  await refusedAll(
    [
      html(`<form><form><input></form></form>`),
      html(`<noscript><p title="</noscript><img src=x onerror=alert(1)>"></p></noscript>`),
      html(`<textarea><p title="</textarea><img src=x onerror=alert(1)>"></textarea>`),
      html(`<title><img src=x onerror=alert(1)></title>`),
      html(`<style><img src=x onerror=alert(1)></style>`),
      html(`<svg><style><img src=x onerror=alert(1)></style></svg>`),
      html(`<math><mi><style><img src=x></style></mi></math>`),
      html(`<template><script>alert(1)</script></template>`),
      html(`<xmp></xmp>`),
      html(`<plaintext><p>x`),
      html(`<iframe srcdoc="<script>alert(1)</script>"></iframe>`),
      html(`<base href="https://evil.test/">`),
      html(`<meta http-equiv="refresh" content="0;url=https://evil.test/">`),
    ],
    "page.element",
  );
  // The noscript trick: the `<img ... onerror>` sits in an attribute, so with
  // the noscript refused nothing else is reported as an element.
  const r = await check(html(`<p title="</noscript><img src=x onerror=alert(1)>">x</p>`));
  assert.ok(r.ok, "inside a quoted attribute it is text, and served escaped");
  assert.ok(r.document.includes(`<p title="&lt;/noscript&gt;&lt;img src=x onerror=alert(1)&gt;">x</p>`));
});

test("nesting a browser would rearrange is refused", async () => {
  await refusedAll(
    [
      html(`<p><div>x</div></p>`), html(`<p><ul><li>x</li></ul></p>`), html(`<p><table></table></p>`), html(`<p><hr></p>`),
      html(`<p><span><p>x</p></span></p>`), html(`<h1><h2>x</h2></h1>`), html(`<p><a href="/"><div>x</div></a></p>`),
      html(`<p><os-form ref="signup"></os-form></p>`), html(`<span><div>x</div></span>`), html(`<pre><pre>x</pre></pre>`),
      html(`<summary>x</summary>`), html(`<li>x</li>`), html(`<div><li>x</li></div>`), html(`<ul><div>x</div></ul>`),
      html(`<dl><p>x</p></dl>`), html(`<dd>x</dd>`), html(`<table><tr><td>x</td></tr></table>`), html(`<table><div>x</div></table>`),
      html(`<tr><td>x</td></tr>`), html(`<td>x</td>`), html(`<table><tbody><td>x</td></tbody></table>`), html(`<figcaption>x</figcaption>`),
      html(`<li><div><li>x</li></div></li>`), html(`<os-form ref="signup"><p>x</p></os-form>`), html(`<caption>x</caption>`),
    ],
    "page.nesting",
  );
  await refusedAll([html(`<table>text</table>`), html(`<ul>text</ul>`), html(`<table><tbody><tr>x<td>y</td></tr></tbody></table>`), html(`<os-form ref="a">x</os-form>`)], "page.nesting");
  await refusedAll([html(`<a href="/a"><a href="/b">x</a></a>`), html(`<a href="/"><div><os-form ref="a"></os-form></div></a>`)], "page.nesting");
  // These are well formed and pass.
  await ok(html(`<a href="/"><div><h2>Card</h2><p>text</p></div></a><ul>\n <li><ul><li>x</li></ul></li>\n</ul><table> <tbody> <tr> <td><table><tbody><tr><td>x</td></tr></tbody></table></td> </tr> </tbody> </table>`));
});

// --- Size limits ------------------------------------------------------------------

test("oversized input is refused", async () => {
  await refusedAll([html("<p>" + "x".repeat(200 * 1024) + "</p>")], "page.too-large");
  await refusedAll([html("é".repeat(100 * 1024 + 1))], "page.too-large");
  await refusedAll([html("<br>".repeat(5001))], "page.too-many-elements");
  await refusedAll([html("<div>".repeat(65) + "x" + "</div>".repeat(65))], "page.too-deep");
  await ok(html("<div>".repeat(64) + "x" + "</div>".repeat(64)));
  await ok(html("<br>".repeat(5000)));
  await refusedAll([css("p{color:red}" + " ".repeat(50 * 1024))], "css.too-large");
  await refusedAll([{ html: "<p>x</p>", title: "t".repeat(201) }, { html: "<p>x</p>", title: "a\nb" }, { html: "<p>x</p>", title: 5 }], "page.title");
  await refusedAll([{ html: "<p>x</p>", description: "d".repeat(501) }], "page.description");
  await refusedAll([{ html: 42 }], "page.html");
  // At most 50 problems are listed.
  const r = await check(html("<script></script>".repeat(200)));
  assert.ok(!r.ok && r.problems.length === 50);
});

// --- CSS --------------------------------------------------------------------------

test("CSS that can load a resource is refused, except url(asset:<id>)", async () => {
  await refusedAll(
    [
      `.a{background:image-set("https://evil.test/a.png" 1x)}`, `.a{background:image-set(url(https://evil.test/a.png) 1x)}`,
      `.a{background:-webkit-image-set("a.png" 1x)}`, `.a{background:IMAGE-SET("a.png" 1x)}`, `.a{background:src("https://evil.test/a.png")}`,
      `.a{background:url(https://evil.test/a.png)}`, `.a{background:url("https://evil.test/a.png")}`, `.a{background:URL( 'https://evil.test/a.png' )}`,
      `.a{background:url(/_os/a/${A1})}`, `.a{background:url(asset:not-an-id)}`, `.a{background:url("asset:${A1}" format)}`,
      `.a{background:image("a.png")}`, `.a{background:cross-fade(url(a.png), red)}`, `.a{background:-webkit-cross-fade(a, b)}`,
      `.a{background:element(#x)}`, `.a{background:-moz-element(#x)}`, `.a{width:expression(alert(1))}`, `.a{cursor:url(x.cur), auto}`,
      `@media (min-width:1px){.a{background:url(https://evil.test/)}}`, `.a{--x:url(https://evil.test/)}`,
    ].map(css),
    "css.url",
  );
  const r = await ok(css(`.a{background:url(asset:${A1})}.b{background:url( "asset:${A2}" )}`));
  assert.deepEqual(r.assets, [A1, A2]);
  assert.ok(r.style.includes(`.a{background:url(/_os/a/${A1})}.b{background:url(/_os/a/${A2})}`));
  assert.equal(r.css, `.a{background:url(asset:${A1})}.b{background:url( "asset:${A2}" )}`);
});

test("CSS at-rules other than @media, @supports, @container and @keyframes are refused", async () => {
  await refusedAll(
    [`@import "https://evil.test/a.css";`, `@import url(x.css);`, `@font-face{font-family:x;src:local(x)}`, `@layer plugin{}`, `@layer os-forms;`, `@namespace svg "x";`, `@charset "utf-8";`, `@page{margin:0}`, `@scope (.a){p{color:red}}`, `@property --x{syntax:"*"}`, `@counter-style x{system:cyclic}`, `@-webkit-media screen{.a{color:red}}`, `@IMPORT "x.css";`, `@media screen{@import "x.css";}`].map(css),
    "css.at-rule",
  );
  await ok(css(`@media (min-width:600px){.a{color:red}}@supports (display:grid){.b{display:grid}}@container (min-width:1px){.c{color:blue}}@keyframes spin{from{opacity:0}50%{opacity:.5}to{opacity:1}}@-webkit-keyframes s{0%{opacity:0}}`));
});

test("CSS selectors cannot reach the kernel's form", async () => {
  const selectors = [
    "*", ".a *", "*.a", ".a > *", "[type=checkbox]", ".a[href]", "div:has(input)", ".a:has(.b)", "form", "input", "LABEL", "button", "select", "textarea",
    ".wrap input", ".a + label", "p:not(form)", "div:is(label, .x)", ".a:where(input)", ".os-form", ".x.os-y", "#os-consent", "os-form", "div os-form",
    ":checked", ".a > :first-child", ":not(.x)", ".a :focus", "::placeholder", ":is(.a)", "& p", "svg|a", "p:nth-child(2n of input)",
  ];
  await refusedAll(selectors.map((s) => css(`${s}{color:red}`)), "css.selector");
  await ok(css(`:root{--brand:#c00}.a:hover{color:var(--brand)}p::before{content:"*"}h1 + p,.card > p ~ p{margin:0}p:not(.x){color:red}a:is(.x,.y){color:blue}#top .form-wrap{padding:1rem}.input-like{border:1px solid}li:nth-child(2n+1){color:red}`));
});

test("CSS that could break out of the plugin layer is refused", async () => {
  await refusedAll([css(`p{color:red}}`), css(`}p{color:red}`), css(`p{color:red`), css(`p{color:red}@media screen{`)], "css.braces");
  await refusedAll([css(`p{color:rgb(1,2,3}`), css(`p{color:red)}`), css(`p[x{color:red}`), css(`p:not(.a{color:red}`)], /^css\./);
  await refusedAll([css(`p{color:red}\\7d p{color:red}`), css(`p{content:"\\7d"}`), css(`p{color:red}</style><script>alert(1)</script>`), css(`p{color:red}/* </style> */`)], "css.syntax");
  await refusedAll([css(`p{color:red}/* never closed`), css(`p{content:"never closed}`), css(`<!-- p{color:red} -->`), css(`p{color:red}x`), css(`color:red;`), css(`.a{p{color:red}}`), css(`.a{&:hover{color:red}}`), css(`p{color:red;}\u0000`)], /^css\./);
  await refusedAll([css(`{color:red}`)], "css.selector");
});

// --- Idempotence --------------------------------------------------------------------

test("checking the kernel's output again gives the same bytes", async () => {
  const inputs: PageInput[] = [
    {
      html: `<P Class="a   b">Tom &amp; Jerry &copy; &#x2014; &lt;tag&gt; "q" &nbsp;</P>\r\n<pre>\n\nline</pre><pre>\nx</pre>` +
        `<a href="/\\evil.test/x">o</a><a href=pricing>p</a><a href="HTTPS://Example.com/a/../b#c">b</a><a href="mailto:a@example.com">m</a>` +
        `<details open=""><summary>s</summary><os-form ref="signup"></os-form></details><img src="asset:${A1}" alt="it&apos;s">`,
      title: "A & B <c>",
      description: `"quoted" & more`,
      css: `.a{background:url(asset:${A1})}\r\n@media (min-width:1px){.b{color:red}}`,
    },
    { html: "" },
    { html: "plain text, no elements" },
  ];
  for (const input of inputs) {
    const first = await ok(input);
    const second = await ok({ html: first.fragment, css: first.css, title: first.title, ...(first.description === null ? {} : { description: first.description }) });
    assert.equal(second.fragment, first.fragment);
    assert.equal(second.css, first.css);
    assert.equal(second.document, first.document);
    assert.equal(second.styleHash, first.styleHash);
    assert.deepEqual(second.links, first.links);
    assert.deepEqual(second.assets, first.assets);
  }
  const r = await ok(inputs[0]);
  assert.ok(r.fragment.startsWith(`<p class="a b">Tom &amp; Jerry © — &lt;tag&gt; "q"  </p>\n<pre>\n\nline</pre><pre>x</pre>`), r.fragment);
});

// --- Review of PR #87 --------------------------------------------------------------

test("the worst inputs within the size limits finish well under a second each", async () => {
  await check(html("<p>warm up</p>"));
  const worst: [string, PageInput][] = [
    ["205 KB of attributes on one tag", html("<p " + "a ".repeat(102360) + ">x</p>")],
    ["16 refused attributes on each of 2,500 tags", html(`<p ${Array.from({ length: 16 }, (_, i) => `x${i}`).join(" ")}>x</p>`.repeat(2500).slice(0, 200 * 1024))],
    ["51,182 unknown references", html("<p>" + "&zz;".repeat(51182) + "</p>")],
    ["5,000 elements, each refused", html("<x></x>".repeat(5000))],
    ["4,999 distinct links", html(Array.from({ length: 4999 }, (_, i) => `<a href="/p${i}">x</a>`).join(""))],
    ["4,000 images of one asset", html(`<img src="asset:${A1}">`.repeat(4000))],
    ["78 lists nested 64 levels deep", html(("<ul><li>".repeat(32) + "x" + "</li></ul>".repeat(32)).repeat(78))],
    ["a 50 KB selector of descendants", css("a ".repeat(25590) + "{}")],
    ["a 50 KB selector list", css("a,".repeat(25590) + "a{}")],
    ["5,500 refused url() functions", css(".a{b:" + 'url("x")'.repeat(5500) + "}")],
    ["950 asset url() functions", css(".a{b:" + `url("asset:${A1}") `.repeat(950) + "}")],
    ["6,398 nested @media blocks", css("@media{".repeat(6398) + "}".repeat(6398))],
    ["16 nested @media around 3,000 rules", css("@media{".repeat(16) + ".a{color:red}".repeat(3000) + "}".repeat(16))],
    ["8,500 rules", css("p{a:b}".repeat(8500))],
  ];
  for (const [name, input] of worst) {
    const t = performance.now();
    const r = await check(input);
    const ms = performance.now() - t;
    assert.ok(typeof r.ok === "boolean", name);
    assert.ok(ms < 1000, `${name} took ${Math.round(ms)} ms`);
  }
});

test("deep CSS nesting is refused, not a stack overflow", async () => {
  await refusedAll([css("@media{".repeat(6398) + "}".repeat(6398)), css("@media{".repeat(17) + "p{color:red}" + "}".repeat(17))], "css.too-deep");
  await ok(css("@media{".repeat(16) + "p{color:red}" + "}".repeat(16)));
  // HTML nesting has its cap too (64), tested above with "oversized input".
  await refusedAll([html("<div>".repeat(5000) + "</div>".repeat(5000))], "page.too-deep");
});

test("the kernel's --os- custom properties and os- keyframes are reserved", async () => {
  await refusedAll([css(".a{--os-accent:red}"), css(".a{color:var(--os-accent)}"), css(".a{--OS-x:1}"), css("@keyframes os-spin{from{opacity:0}}"), css('@keyframes "os-spin"{from{opacity:0}}'), css("@-webkit-keyframes OS-x{to{opacity:1}}")], "css.reserved");
  await ok(css(".a{--accent:red;color:var(--accent)}@keyframes spin{to{opacity:1}}.b{animation:spin 1s}"));
});

test("type selectors name only elements a page can hold", async () => {
  const refused = ["option", "optgroup", "fieldset", "legend", "datalist", "output", "meter", "progress", "svg", "iframe", "x-widget", "p:not(fieldset)", "div:is(option)", "li:nth-child(2 of option)", ".a > legend"];
  await refusedAll(refused.map((s) => css(`${s}{color:red}`)), "css.selector", /only elements a page can hold/);
  await ok(css(`html{color:#222}body{margin:0}main,section,article,table,td,th,details,summary,figcaption{color:red}p:lang(en){color:red}li:nth-child(odd){color:red}li:nth-child(2 of .x){color:red}`));
});

test("a public origin that is not https is refused, except http on localhost (local development)", async () => {
  for (const publicOrigin of ["http://example.com", "http://127.0.0.1:8787", "http://localhost.example.com", "example.com", "ftp://example.com", ""]) {
    const [r] = await checkMany([html("<p>x</p>")], { publicOrigin, path: "/x" });
    assert.ok(!r.ok && r.problems[0].code === "page.origin", publicOrigin);
  }
  for (const publicOrigin of ["http://localhost:4321", "http://site.localhost:4321"]) {
    const [r] = await checkMany([html("<p>x</p>")], { publicOrigin, path: "/x" });
    assert.ok(r.ok, publicOrigin);
  }
});

test("Latin-1 named references are understood, by exact name and semicolon", async () => {
  const r = await ok(html("<p>&eacute;&Eacute;&yuml;&iexcl;&not;&times;&divide;&szlig;&nbsp;&iquest;&AElig;&thorn;</p>"));
  assert.equal(r.fragment, "<p>\u00e9\u00c9\u00ff\u00a1\u00ac\u00d7\u00f7\u00df\u00a0\u00bf\u00c6\u00fe</p>");
  await refusedAll([html("<p>&notit;</p>"), html("<p>&eacute</p>"), html("<p>&Notin;</p>")], "page.entity");
});

test("refusals say how to fix the common mistakes", async () => {
  await refusedAll([html("<table><tr><td>x</td></tr></table>")], "page.nesting", /wrap the rows in <tbody>/);
  await refusedAll([html(`<a href="/p?a=1&b=2">x</a>`), html("<p>AT&T</p>")], "page.entity", /\?a=1&amp;b=2/);
  await ok(html(`<a href="/p?a=1&amp;b=2">x</a><p>AT&amp;T</p>`));
});
