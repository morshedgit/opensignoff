// Pure Node unit test of the kernel's card sanitizer (issue #301,
// worker/kernel/card-sanitizer.ts, docs/store.md section 10): the security
// boundary for a plugin's card, drawn in a shadow root on the app's origin.
// Every attack here must be refused (the card is not shown and the shell
// draws its own text card); what passes is the kernel's own serialization.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CARD_LIMITS, sanitizeCard, type CardOk } from "../worker/kernel/card-sanitizer.ts";

const FILE = "0b0e2c4a-1111-4222-8333-944455566677";

function ok(html: string): CardOk {
  const r = sanitizeCard(html);
  assert.ok(r.ok, `expected a pass for ${JSON.stringify(html)}, got ${JSON.stringify(!r.ok && r.problems)}`);
  return r;
}
// Each input must be refused, with a problem whose code matches.
function refused(inputs: string[], code: RegExp) {
  for (const html of inputs) {
    const r = sanitizeCard(html);
    assert.ok(!r.ok, `expected a refusal for ${JSON.stringify(html)}, got ${JSON.stringify(r)}`);
    assert.ok(
      r.problems.some((p) => code.test(p.code)),
      `expected ${code} for ${JSON.stringify(html)}, got ${JSON.stringify(r.problems)}`,
    );
    assert.ok(r.problems.every((p) => typeof p.where === "string" && p.where !== ""), "every problem says where");
  }
}
const styled = (css: string) => `<style>${css}</style><p class="t">x</p>`;

test("a plain card passes and comes back as the kernel's own serialization", () => {
  const r = ok(`<article class="c"><h3>Spring &amp; summer</h3><p>Opens <time datetime="2026-12-01">Dec 1</time></p><img src="/api/files/${FILE}" alt="Cover" width="320"></article>`);
  assert.equal(r.html, `<article class="c"><h3>Spring &amp; summer</h3><p>Opens <time datetime="2026-12-01">Dec 1</time></p><img src="/api/files/${FILE}" alt="Cover" width="320" loading="lazy" decoding="async"></article>`);
  assert.equal(r.css, "");
  // Checking the output again gives the same output.
  assert.equal(ok(r.html.replace(/ loading="lazy" decoding="async"/, "")).html, r.html);
});

test("styles: <style> text is checked as CSS and returned apart from the markup", () => {
  const css = ":host { color: var(--os-text); background: var(--os-surface) } .t { font-weight: 600; border-radius: calc(var(--os-radius) * 2) } @media (min-width: 600px) { .t { font-size: 18px } }";
  const r = ok(styled(css));
  assert.equal(r.css, css);
  assert.equal(r.html, `<p class="t">x</p>`);
  assert.ok(!r.html.includes("<style"), "the markup holds no style element");
  ok(styled(`.t { background-image: url("/api/files/${FILE}"); background-size: cover }`));
  ok(styled(`.t { background: url(/api/files/${FILE}) }`));
  ok(styled(`.t { position: relative } .t span { position: absolute; inset: 0 }`));
  ok(styled(`:host(.x) p, :host { color: inherit } p:not(.t) { color: red }`));
});

test("script and event handlers are refused", () => {
  refused(["<script>alert(1)</script>", "<p>a<script src=https://example.com/x.js></script></p>", "<SCRIPT>alert(1)</SCRIPT>", "<noscript><p>x</p></noscript>", "<template><p>x</p></template>"], /^card\.element$/);
  refused([`<img src="/api/files/${FILE}" onerror="alert(1)">`, `<p onclick="alert(1)">x</p>`, `<a href="https://example.com" onmouseover=alert(1)>x</a>`, `<p ONLOAD="x">y</p>`, `<p style="color:red">x</p>`], /^card\.attribute$/);
  refused(["<svg onload=alert(1)></svg>", "<svg><script>alert(1)</script></svg>", "<math><mi>x</mi></math>", "<img/src=x onerror=alert(1)>"], /^card\.(element|markup|attribute)$/);
});

test("forms, frames, objects, base and meta are refused", () => {
  refused(["<form action=https://example.com><button>Go</button></form>", "<input name=x>", "<button>x</button>", "<iframe src=https://example.com></iframe>", "<frame>", "<object data=x></object>", "<embed src=x>", "<base href=https://example.com/>", `<meta http-equiv="refresh" content="0;url=https://example.com">`, "<link rel=stylesheet href=https://example.com/a.css>", "<video src=x></video>", "<dialog open>x</dialog>"], /^card\.element$/);
});

test("links: only https: and app routes; javascript:, data:, protocol-relative and relative links are refused", () => {
  const a = (href: string) => `<a href="${href}">x</a>`;
  assert.equal(ok(a("https://example.com/a?b=1&amp;c=2")).html, `<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">x</a>`);
  assert.equal(ok(a("#/store/notes.note/abc")).html, `<a href="#/store/notes.note/abc">x</a>`);
  refused(
    [
      a("javascript:alert(1)"),
      a("JavaScript:alert(1)"),
      a(" javascript:alert(1)"),
      a("java\tscript:alert(1)"),
      a("data:text/html,<script>alert(1)</script>"),
      a("data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="),
      a("//evil.example.com/x"),
      a("///evil.example.com"),
      a("/\\evil.example.com"),
      a("https:/\\evil.example.com"),
      a("https:evil.example.com"),
      a("http://example.com"),
      a("/api/me"),
      a("x"),
      a("mailto:a@example.com"),
      a("https://user:pass@example.com"),
      a("#/contacts/x"),
      a("vbscript:x"),
    ],
    /^card\.href$/,
  );
});

test("an entity- or unicode-encoded javascript: is decoded first, then refused", () => {
  const a = (href: string) => `<a href="${href}">x</a>`;
  refused(
    [
      a("&#106;avascript:alert(1)"),
      a("&#x6A;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;&#x3A;alert(1)"),
      a("javascript&colon;alert(1)"),
      a("&#x0000106;avascript:alert(1)"),
      a("ｊavascript:alert(1)"),
      a("java&Tab;script:alert(1)"),
      a("https&colon;//evil.example.com".replace("https", "javascript")),
    ],
    /^card\.(href|entity)$/,
  );
  // An unknown or unterminated reference is refused, never guessed.
  refused([a("&#106avascript:alert(1)"), a("&jscr;x")], /^card\.entity$/);
});

test("images: only workspace files on the app's origin; outside hosts and data: are refused", () => {
  refused(
    [
      `<img src="https://example.com/a.png">`,
      `<img src=https://outside.example.com/x.png>`,
      `<img src="//example.com/a.png">`,
      `<img src="data:image/png;base64,iVBORw0KGgo=">`,
      `<img src="data:image/svg+xml,<svg onload=alert(1)>">`,
      `<img src="/api/files/../me">`,
      `<img src="/api/files/${FILE}?x=1">`,
      `<img src="/_os/m/${FILE}/a.png">`,
      `<img src="javascript:alert(1)">`,
      `<img alt="no source">`,
    ],
    /^card\.(src|attribute)$/,
  );
});

test("CSS that loads, escapes the card or sets the theme is refused", () => {
  refused([styled("@import url(https://example.com/a.css);"), styled(`@import "https://example.com/a.css";`), styled("@font-face { font-family: x; src: url(https://example.com/f.woff) }"), styled("@namespace svg url(http://www.w3.org/2000/svg);"), styled("@layer x { p { color: red } }"), styled("@keyframes k { from { color: red } }")], /^css\.at-rule$/);
  refused([styled(".t { background: url(https://example.com/a.png) }"), styled(`.t { background-image: url("https://example.com/a.png") }`), styled(".t { background: url(//example.com/a.png) }"), styled(".t { background: url(data:image/png;base64,AAAA) }"), styled(`@supports (background: url(https://example.com/x)) { .t { color: red } }`)], /^css\.url$/);
  refused([styled(".t { position: fixed; inset: 0 }"), styled(".t { position: sticky; top: 0 }"), styled(".t { position: -webkit-sticky }")], /^css\.position$/);
  refused([styled(".t { width: expression(alert(1)) }"), styled(".t { background: image-set(\"a.png\" 1x) }"), styled(".t { content: attr(title) }"), styled(".t { width: env(safe-area-inset-top) }"), styled(".t { background: -webkit-image-set(\"a.png\" 1x) }")], /^css\.(function|property|content)$/);
  refused([styled(".t { --os-accent: red }"), styled(":host { --x: 1px }"), styled(".t { color: var(--x) }"), styled(".t { color: var(--os-accent, red) }")], /^css\.var$/);
  refused([styled(".t { behavior: url(x.htc) }"), styled(".t { -moz-binding: url(x) }"), styled(".t { cursor: pointer }"), styled(".t { animation: k 1s }"), styled(".t { pointer-events: none }"), styled(".t { transform: scale(2) }")], /^css\.property$/);
  refused([styled(".t { color: red !important }")], /^css\.declaration$/);
});

test("</style> breakouts, escapes and comments in CSS are refused", () => {
  refused([
    `<style>.t { color: red }</style ><img src=x onerror=alert(1)>`,
    `<style>.t { color: red </style><script>alert(1)</script><style> }</style>`,
    `<style>p { color: red }</style/><p>x</p>`,
  ], /^(card|css)\./);
  refused([`<style>.t { font-family: "</style><script>alert(1)</script>" }</style>`, `<style>.t { color: red } <!-- --></style>`, `<style>.t { col\\6f r: red }</style>`, `<style>.t { background: u\\72l(https://example.com) }</style>`], /^(css\.syntax|card\.(element|unclosed|mismatch|markup))$/);
  refused(["<style>.t { color: red }", `<div><style>p{color:red}</style></div>`, `<style media="all">p{}</style>`], /^card\.(unclosed|nesting|attribute)$/);
});

test("selectors stay inside the card", () => {
  refused([styled("* { color: red }"), styled("[href] { color: red }"), styled(":checked { color: red }"), styled("::slotted(p) { color: red }"), styled(":host ::part(x) { color: red }"), styled(":host-context(body) { color: red }"), styled(":has(p) { color: red }"), styled("body p { color: red }"), styled("html { color: red }"), styled("input { color: red }"), styled("svg|a { color: red }")], /^css\.selector$/);
});

test("broken markup a browser would repair is refused", () => {
  refused(["<p>x", "</div>", "<b><i>x</b></i>", "<p><div>x</div></p>", "<table><tr><td>x</td></tr></table>", "<ul>text</ul>", "<!-- note --><p>x</p>", "<!doctype html><p>x</p>", "<a href=\"#/store/a.b\"><a href=\"#/store/a.c\">x</a></a>", "x < y"], /^card\./);
});

test("a card over 20 KB is refused before it is parsed", () => {
  const big = `<p>${"x".repeat(CARD_LIMITS.bytes)}</p>`;
  refused([big], /^card\.too-large$/);
  // Multi-byte text counts in bytes.
  refused([`<p>${"é".repeat(CARD_LIMITS.bytes / 2 + 1)}</p>`], /^card\.too-large$/);
  ok(`<p>${"x".repeat(CARD_LIMITS.bytes - 7)}</p>`);
  refused([42 as unknown as string], /^card\.html$/);
});

test("the card's host keeps the box the app gives it: :host may set how it looks, never where it sits or its size", () => {
  ok(styled(":host { color: var(--os-text); background: var(--os-surface); border-radius: 6px }"));
  refused(
    [
      ":host { margin: -400px }",
      ":host { top: -300px; left: -300px }",
      ":host { inset: 0 }",
      ":host { z-index: 9999 }",
      ":host { width: 300vw; height: 300vh }",
      ":host { display: contents }",
      ":host { position: absolute }",
      ":host { overflow: visible }",
      ":host { box-shadow: 0 0 0 9999px black }",
      ":host { outline: 9999px solid black }",
      ":host(.x) { margin: -10px }",
      "@media (min-width: 1px) { :host { margin: -400px } }",
      // Padding and border widths grow the box past its width and height.
      ":host { padding: 0 2000px }",
      ":host { padding-block: 900px }",
      ":host { border: 1000px solid red }",
      ":host { border-width: 1000px }",
      ":host { border-style: solid }",
    ].map(styled),
    /^css\.host$/,
  );
  refused([":host { transform: scale(30) }", ":host { translate: 10px }", ":host { contain: none }"].map(styled), /^css\.property$/);
  // The card's own elements may move inside the box, which clips them.
  ok(styled(".t { position: absolute; top: -10px; margin: -4px; z-index: 2; padding: 8px; border: 1px solid var(--os-border) }"));
});

test("checking a card's CSS takes linear time: 20 KB of comments and spaces in a selector", () => {
  const filler = "/**/ ".repeat(Math.floor((CARD_LIMITS.bytes - 60) / 5));
  const html = `<style>p ${filler}a{color:red}</style><p>x</p>`;
  assert.ok(new TextEncoder().encode(html).length <= CARD_LIMITS.bytes);
  sanitizeCard(html);
  const start = performance.now();
  for (let i = 0; i < 5; i++) sanitizeCard(html);
  const each = (performance.now() - start) / 5;
  assert.ok(each < 25, `about ${each.toFixed(1)} ms a card`);
});

test("bidi embeddings, overrides and isolates are refused, written or as references", () => {
  refused(["<p>\u202egnp.exe</p>", "<p title=\"a\u2066b\">x</p>", "<a href=\"https://example.com/\">\u202d</a>"], /^card\.text$/);
  refused(["<p>&#x202E;gnp.exe</p>", "<p>&#8238;x</p>", "<p title=\"&#x2067;\">x</p>"], /^card\.entity$/);
  ok("<p>\u05e9\u05dc\u05d5\u05dd and \u0645\u0631\u062d\u0628\u0627</p>");
});
