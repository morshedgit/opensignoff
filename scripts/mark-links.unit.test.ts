// The send marker on links to the business site in marketing email
// (forms.ts markHtml and markText): only <a href> values in the HTML and
// bare addresses in the text, and only the site's own origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markHtml, markText } from "../worker/kernel/forms.ts";

const O = "https://example.com";

test("the HTML part: only <a href> values to the site's own origin", () => {
  assert.equal(markHtml(`<a href="https://example.com/join?a=1&amp;b=2">x</a>`, [O], "S"), `<a href="https://example.com/join?a=1&amp;b=2&os_s=S">x</a>`);
  assert.equal(markHtml(`<a class="b" href='https://example.com'>x</a>`, [O], "S"), `<a class="b" href='https://example.com?os_s=S'>x</a>`);
  assert.equal(markHtml(`<a href="https://example.com/a#top">x</a>`, [O], "S"), `<a href="https://example.com/a?os_s=S#top">x</a>`);
  for (const left of [
    `<style>.h { background: url(https://example.com/bg.png); }</style>`,
    `<div style="background:url('https://example.com/bg.png')">x</div>`,
    `<img src="https://example.com/hero.png">`,
    `<a href="https://example.com@evil.example/">x</a>`,
    `<a href="https://example.com:8443/x">x</a>`,
    `<a href="https://example.com.evil.example/x">x</a>`,
    `<p>https://example.com/join</p>`,
  ])
    assert.equal(markHtml(left, [O], "S"), left);
});

test("the text part: bare addresses to the site's own origin, sentence punctuation left outside", () => {
  assert.equal(markText("See https://example.com/join.", [O], "S"), "See https://example.com/join?os_s=S.");
  assert.equal(markText("(https://example.com/join)", [O], "S"), "(https://example.com/join?os_s=S)");
  assert.equal(markText("https://example.com/join?a=1, then", [O], "S"), "https://example.com/join?a=1&os_s=S, then");
  for (const left of ["https://example.com@evil.example/", "https://example.com:8443/x", "https://example.com.evil.example/x", "http://example.com/x"]) assert.equal(markText(left, [O], "S"), left);
  assert.equal(markText("https://example.com/x", [], "S"), "https://example.com/x");
});

// Issue #380: the main site's origins (SITE_ORIGINS) are marked too, each
// matched exactly, next to the public host's.
const ORIGINS = ["https://go.example.com", "https://example.com", "https://www.example.com"];

test("links to the public host and to each main-site origin are marked, and nothing else", () => {
  assert.equal(markHtml(`<a href="https://example.com/offer">a</a><a href="https://go.example.com/join">b</a><a href='https://www.example.com/?x=1'>c</a>`, ORIGINS, "S"), `<a href="https://example.com/offer?os_s=S">a</a><a href="https://go.example.com/join?os_s=S">b</a><a href='https://www.example.com/?x=1&os_s=S'>c</a>`);
  assert.equal(markText("Offer: https://example.com/offer, or https://www.example.com.", ORIGINS, "S"), "Offer: https://example.com/offer?os_s=S, or https://www.example.com?os_s=S.");
  // One marker a link, however many origins are listed.
  assert.equal(markText("https://example.com/a", [O, O], "S"), "https://example.com/a?os_s=S");
  for (const left of ["https://example.com.evil.test/x", "https://evil.test/https://example.com/x", "https://example.com@evil.test/", "https://shop.example.com/x", "https://example.com:8443/x", "http://example.com/x", "https://evil-example.com/x"]) {
    assert.equal(markText(left, ORIGINS, "S"), left);
    assert.equal(markHtml(`<a href="${left}">x</a>`, ORIGINS, "S"), `<a href="${left}">x</a>`);
  }
  assert.equal(markHtml(`<a href="https://example.com/x">x</a>`, [], "S"), `<a href="https://example.com/x">x</a>`);
});
