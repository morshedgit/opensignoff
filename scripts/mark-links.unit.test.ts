// The send marker on links to the business site in marketing email
// (forms.ts markHtml and markText): only <a href> values in the HTML and
// bare addresses in the text, and only the site's own origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markHtml, markText } from "../worker/kernel/forms.ts";

const O = "https://example.com";

test("the HTML part: only <a href> values to the site's own origin", () => {
  assert.equal(markHtml(`<a href="https://example.com/join?a=1&amp;b=2">x</a>`, O, "S"), `<a href="https://example.com/join?a=1&amp;b=2&os_s=S">x</a>`);
  assert.equal(markHtml(`<a class="b" href='https://example.com'>x</a>`, O, "S"), `<a class="b" href='https://example.com?os_s=S'>x</a>`);
  assert.equal(markHtml(`<a href="https://example.com/a#top">x</a>`, O, "S"), `<a href="https://example.com/a?os_s=S#top">x</a>`);
  for (const left of [
    `<style>.h { background: url(https://example.com/bg.png); }</style>`,
    `<div style="background:url('https://example.com/bg.png')">x</div>`,
    `<img src="https://example.com/hero.png">`,
    `<a href="https://example.com@evil.example/">x</a>`,
    `<a href="https://example.com:8443/x">x</a>`,
    `<a href="https://example.com.evil.example/x">x</a>`,
    `<p>https://example.com/join</p>`,
  ])
    assert.equal(markHtml(left, O, "S"), left);
});

test("the text part: bare addresses to the site's own origin, sentence punctuation left outside", () => {
  assert.equal(markText("See https://example.com/join.", O, "S"), "See https://example.com/join?os_s=S.");
  assert.equal(markText("(https://example.com/join)", O, "S"), "(https://example.com/join?os_s=S)");
  assert.equal(markText("https://example.com/join?a=1, then", O, "S"), "https://example.com/join?a=1&os_s=S, then");
  for (const left of ["https://example.com@evil.example/", "https://example.com:8443/x", "https://example.com.evil.example/x", "http://example.com/x"]) assert.equal(markText(left, O, "S"), left);
  assert.equal(markText("https://example.com/x", null, "S"), "https://example.com/x");
});
