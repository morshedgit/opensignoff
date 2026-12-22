// Issue #436: list sections in flow emails, without a Worker: the template
// rules and the fill (contract/v0/flow.ts), the manifest's list providers
// (contract/v0/validate.ts), and the kernel's check of what a provider
// gives and its cache (worker/kernel/lists.ts) on the node:sqlite stand-in
// for D1 with a fake provider. Every address is on example.com.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emailProblems, flowProblems, inertText, itemPlaces, listUses, renderFlowEmail, withLists, type Flow, type ListItem } from "../contract/v0/flow.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { checkItems, cleanText, LIST_RESULT_MAX_BYTES, LIST_RETRY_MS, LIST_STALE_MS, LIST_TTL_MS, listItems, sameDecl, TEXT_MAX, type FrozenList, type ListCall } from "../worker/kernel/lists.ts";
import { fakeD1 } from "./fake-d1.ts";
import { bundle } from "./kit.ts";

const REF = "shop.events";
const LAYOUT_HTML = '<h1>News</h1>{{#list.shop.events}}<p><img src="{{item.image}}" alt=""><a href="{{item.url}}">{{item.title}}</a></p>{{/list.shop.events}}<p>Bye {{first_name|there}}</p>';
const LAYOUT_TEXT = "News\n{{#list.shop.events}}- {{item.title}}: {{item.url}}\n{{/list.shop.events}}Bye";
const email = { subject: "News for {{first_name|you}}", html: LAYOUT_HTML, text: LAYOUT_TEXT };
const ITEMS: ListItem[] = [
  { title: "Spring opening", url: "https://example.com/e/spring", image: "https://example.com/img/spring.jpg" },
  { title: "Fish & chips", url: "https://example.com/e/fish?a=1&b=2", image: "" },
];
const DECL: FrozenList = { plugin: "shop", name: "events", title: "Upcoming events", fields: [{ name: "title", type: "text" }, { name: "url", type: "url" }, { name: "image", type: "image" }], max: 5, action: "events", count: 3 };

describe("the template rules (issue #436)", () => {
  test("sections in the html and the text, item fields only inside them, never nested", () => {
    assert.deepEqual(emailProblems(email, "/e"), []);
    const uses = listUses(email);
    assert.deepEqual([...uses.keys()], [REF]);
    assert.deepEqual([...uses.get(REF)!.fields].sort(), ["image", "title", "url"]);
    assert.deepEqual(uses.get(REF)!.places.map((p) => `${p.field}:${p.where}`), ["image:src", "url:href", "title:text"]);
    const two = { subject: "s", html: "{{#list.shop.events}}a{{/list.shop.events}} and {{#list.blog-x.posts}}{{item.title}}{{/list.blog-x.posts}}", text: "t" };
    assert.deepEqual(emailProblems(two, "/e"), [], "two lists, one after the other");
    const bad = (e: Partial<typeof email>) => emailProblems({ ...email, ...e }, "/e").map((p) => `${p.path}: ${p.message}`).join("\n");
    assert.match(bad({ subject: "{{#list.shop.events}}x{{/list.shop.events}}" }), /\/e\/subject: .*list sections go in the html and the text only/);
    assert.match(bad({ subject: "{{item.title}}" }), /\/e\/subject/);
    assert.match(bad({ html: "<p>{{item.title}}</p>" }), /\/e\/html: placeholders may be/, "an item field outside a section");
    assert.match(bad({ html: "{{#list.shop.events}}a{{#list.shop.other}}b{{/list.shop.other}}{{/list.shop.events}}" }), /never nested/);
    assert.match(bad({ text: "{{#list.shop.events}}a" }), /never closed/);
    assert.match(bad({ text: "a{{/list.shop.events}}" }), /was not opened/);
    assert.match(bad({ text: "{{#list.shop.events}}a{{/list.shop.other}}" }), /closes the section of list shop\.events/);
    assert.match(bad({ html: "{{#list.Shop.events}}x{{/list.Shop.events}}" }), /placeholders may be/, "not a list name");
    assert.match(bad({ html: "{{#other}}x{{/other}}" }), /placeholders may be/, "no other section");
    assert.match(bad({ html: Array.from({ length: 6 }, () => "{{#list.shop.events}}x{{/list.shop.events}}").join("") }), /at most 5 list sections/);
  });

  test("the flow names each list it shows, with a count from 1 to 10", () => {
    const steps: Flow["steps"] = [{ id: "a", send: { template: "t" }, next: "z" }, { id: "z", end: true }];
    assert.deepEqual(flowProblems({ steps, lists: { [REF]: {} } }), []);
    assert.deepEqual(flowProblems({ steps, lists: { [REF]: { count: 10 } } }), []);
    const msg = (lists: unknown) => flowProblems({ steps, lists }).map((p) => `${p.path}: ${p.message}`).join("\n");
    assert.match(msg({ [REF]: { count: 0 } }), /\/lists\/shop\.events\/count/);
    assert.match(msg({ [REF]: { count: 11 } }), /\/lists\/shop\.events\/count/);
    assert.match(msg({ [REF]: { count: 2.5 } }), /count/);
    assert.match(msg({ [REF]: { count: 2, feed: "x" } }), /a list is \{ count\? \}/);
    assert.match(msg({ "not a list": {} }), /a list is named <plugin>\.<name>/);
    assert.match(msg({}), /1 to 5 lists/);
    assert.match(msg([REF]), /\/lists: lists is/);
    // Frozen (the card's check): an email showing a list the flow does not name.
    const frozen = { steps: [{ id: "a", send: { template: "t", ...email }, next: "z" }, { id: "z", end: true }] };
    assert.match(flowProblems(frozen, { frozen: true }).map((p) => p.message).join("\n"), /this email shows the list shop\.events, so the flow names it/);
    assert.deepEqual(flowProblems({ ...frozen, lists: { [REF]: { count: 2 } } }, { frozen: true }), []);
  });
});

describe("where a list's value may go in the html (issue #436)", () => {
  const where = (html: string) => itemPlaces(html).map((p) => `${p.field}:${p.where}`);
  const refusal = (html: string) =>
    emailProblems({ subject: "s", html: `{{#list.shop.events}}${html}{{/list.shop.events}}`, text: "t" }, "/e")
      .map((p) => p.message)
      .join("\n");
  test("text nodes and whole quoted href or src values only", () => {
    assert.deepEqual(where('<p>{{item.title}}</p><a href="{{item.url}}">x</a><img src=\'{{item.image}}\'>'), ["title:text", "url:href", "image:src"]);
    assert.deepEqual(where('<a title=">" href="{{item.url}}">{{item.title}}</a>'), ["url:href", "title:text"], "a quoted > does not end the tag");
    assert.deepEqual(where("a < b {{item.title}}"), ["title:text"], "a < that opens no tag");
  });
  test("refused: the review's probe and every other place", () => {
    const cases: [string, RegExp][] = [
      ['<a title=">" href="https://example.com/{{item.title}}">x</a>', /in href, but not as its whole value/],
      ['<a title="{{item.title}}">x</a>', /in the attribute title/],
      ['<a href={{item.url}}>x</a>', /in the unquoted value of href/],
      ['<p style="background:url({{item.image}})">x</p>', /in the attribute style/],
      ['<p onclick="{{item.url}}">x</p>', /in the attribute onclick/],
      ["<style>p { background: url({{item.image}}) }</style>", /inside <style>/],
      ["<script>var x = '{{item.title}}'</script>", /inside <script>/],
      ["<textarea>{{item.title}}</textarea>", /inside <textarea>/],
      ["<!-- {{item.title}} -->", /inside an HTML comment/],
      ["<p {{item.title}}>x</p>", /in an attribute name/],
    ];
    for (const [html, why] of cases) assert.match(refusal(html), why, html);
    // The review's probe: a quoted ">" before an href holding a text field.
    assert.deepEqual(where('<a title=">" href="{{item.title}}">x</a>'), ["title:href"], "found as href, so the ask checks its type (sends.ts refuses a text field there)");
  });
  test("round 2: comments and raw-text elements end where a browser ends them", () => {
    const probes = [
      '<!-- x --!><a title="-->" href="{{item.title}}">x</a>',
      '<!--><a title="-->" href="{{item.title}}">x</a>',
      '<!---><a title="-->" href="{{item.title}}">x</a>',
      "<style></stylex>{{item.title}}</style>",
      "<script></scripty>{{item.title}}</script>",
      "<STYLE>{{item.title}}</STYLE >",
    ];
    for (const html of probes) {
      assert.ok(refusal(html).length > 0, html);
      // Never a text field as a whole href: either refused outright or
      // placed as href (and the ask checks the type) or bad, never "text".
      assert.ok(!itemPlaces(html).some((p) => p.where === "text"), `${html}: ${JSON.stringify(itemPlaces(html))}`);
    }
    assert.deepEqual(where('<!-- x --!><a title="-->" href="{{item.title}}">x</a>'), ["title:href"], "the comment ends at --!>, so the href is seen");
    assert.deepEqual(where('<!--><a href="{{item.url}}">x</a>'), ["url:href"], "<!--> is an empty comment");
    assert.match(refusal('<!-- x --!><p>{{item.title}}</p>'), /may not hold "--!>", "<!-->" or "<!--->"/);
    assert.match(refusal("<style>p{}{{item.title}}"), /must close every <style>/);
    assert.match(refusal("<style></stylex>{{item.title}}</style>"), /inside <style>/);
  });

  test("round 2: href only on a and area, src only on img", () => {
    assert.deepEqual(where('<area href="{{item.url}}">'), ["url:href"]);
    for (const html of ['<link href="{{item.url}}">', '<base href="{{item.url}}">', '<script src="{{item.url}}"></script>', '<iframe src="{{item.url}}"></iframe>', '<embed src="{{item.url}}">', '<video src="{{item.url}}"></video>', '<audio src="{{item.url}}"></audio>', '<source src="{{item.url}}">', '<track src="{{item.url}}">', '<input type="image" src="{{item.url}}">', '<img href="{{item.url}}">', '<a src="{{item.url}}">x</a>'])
      assert.match(refusal(html), /only <a href>, <area href> and <img src> may hold one|inside <script>|inside <iframe>/, html);
  });

  test("round 2: at render a text value never works as an address", () => {
    assert.equal(inertText("javascript:alert(1)"), "");
    assert.equal(inertText("Hi JaVaScRiPt :x"), "");
    assert.equal(inertText("data:text/html,x"), "");
    assert.equal(inertText("vbscript:x"), "");
    assert.equal(inertText("mailto:a"), "mailto :a");
    assert.equal(inertText("//evil.example.com"), "/ /evil.example.com");
    // Issue #442: a browser reads a backslash in an address as "/".
    assert.equal(inertText("\\\\evil.example.com"), "\\ \\evil.example.com");
    assert.equal(inertText("/\\evil.example.com"), "/ \\evil.example.com");
    assert.equal(inertText("\\/evil.example.com"), "\\ /evil.example.com");
    assert.equal(inertText(" \\\\0x5db8d822\\x"), " \\ \\0x5db8d822\\x");
    // Issue #442: "data:" only as an address, with a media type or none.
    assert.equal(inertText("Big data: trends"), "Big data: trends");
    assert.equal(inertText("data: text/html,x"), "");
    assert.equal(inertText("see data:,x"), "");
    assert.equal(inertText("data:;base64,eA=="), "");
    assert.equal(inertText("\u0001data:text/html,x"), "", "a control character before it");
    assert.equal(inertText("(data:text/html,x)"), "");
    assert.equal(inertText("Metadata: text/plain"), "Metadata: text/plain");
    assert.equal(inertText("Update: new hours"), "Update: new hours");
    // Even placed in an href by a scanner mistake, the value is no link.
    const html = '{{#list.shop.events}}<p>{{item.title}}</p>{{/list.shop.events}}';
    assert.equal(withLists(html, { [REF]: [{ title: "javascript:alert(1)" }, { title: "//evil.example.com" }] }, true), "<p></p><p>/ /evil.example.com</p>");
  });

  test("at render, a value in a place the ask would refuse is left empty, and href or src gets only https", () => {
    const html = '{{#list.shop.events}}<a title="{{item.title}}" href="{{item.url}}">{{item.title}}</a><style>{{item.title}}</style>{{/list.shop.events}}';
    const out = withLists(html, { [REF]: [{ title: "Hi", url: "javascript:alert(1)" }] }, true);
    assert.equal(out, '<a title="" href="">Hi</a><style></style>');
    assert.equal(withLists(html, { [REF]: [{ title: "Hi", url: "https://example.com/a" }] }, true), '<a title="" href="https://example.com/a">Hi</a><style></style>');
  });

  // Issue #442: inside <svg> and <math> a browser reads tags in <style> and
  // <title>, which the scan takes as raw text.
  test("an html part with a list section may not hold <svg> or <math>", () => {
    assert.match(refusal('<svg><style><a title="</style>" href="{{item.title}}"></a></style></svg>'), /may not hold <svg>/);
    assert.match(refusal("<SVG/onload=x>{{item.title}}</SVG>"), /may not hold <svg>/);
    assert.match(refusal("<math><title>{{item.title}}</title></math>"), /may not hold <math>/);
    assert.match(refusal("<p>{{item.title}}</p><Math></Math>"), /may not hold <math>/);
    assert.equal(refusal("<p>{{item.title}}</p><p>svg and math</p>"), "", "the words are fine");
    // Without a list section the part may hold them.
    assert.deepEqual(emailProblems({ subject: "s", html: '<svg viewBox="0 0 1 1"></svg><math></math>', text: "t" }, "/e"), []);
    // At send, such a part gets no value anywhere.
    const html = '{{#list.shop.events}}<svg><style><a title="</style>" href="{{item.url}}">{{item.title}}</a></style></svg>{{/list.shop.events}}';
    assert.equal(withLists(html, { [REF]: [{ title: "Hi", url: "https://example.com/a" }] }, true), '<svg><style><a title="</style>" href=""></a></style></svg>');
  });
});

describe("the fill (issue #436)", () => {
  test("each item fills the layout once, escaped in the html; the rest is filled as before", () => {
    const r = renderFlowEmail(email, { name: "Ann Lee" }, { [REF]: ITEMS });
    assert.equal(
      r.html,
      '<h1>News</h1><p><img src="https://example.com/img/spring.jpg" alt=""><a href="https://example.com/e/spring">Spring opening</a></p><p><img src="" alt=""><a href="https://example.com/e/fish?a=1&#38;b=2">Fish &#38; chips</a></p><p>Bye Ann</p>',
    );
    assert.equal(r.text, "News\n- Spring opening: https://example.com/e/spring\n- Fish & chips: https://example.com/e/fish?a=1&b=2\nBye");
    assert.equal(r.subject, "News for Ann");
  });

  test("no items: the section is left out and the rest goes", () => {
    const r = renderFlowEmail(email, { name: null });
    assert.equal(r.html, "<h1>News</h1><p>Bye there</p>");
    assert.equal(r.text, "News\nBye");
  });

  test("nothing put in is read again: a hostile value or name shows as written, its braces broken (issue #477)", () => {
    const hostile: ListItem[] = [{ title: '{{email}} {{/list.shop.events}} <script>alert(1)</script> "x" \'y\'', url: "https://example.com/a", image: "" }];
    const r = renderFlowEmail(email, { name: "Ann", email: "ann@example.com" }, { [REF]: hostile });
    assert.ok(r.html.includes("&#123;{email}} &#123;{/list.shop.events}} &#60;script&#62;alert(1)&#60;/script&#62; &#34;x&#34; &#39;y&#39;"), r.html);
    assert.ok(!r.html.includes("ann@example.com") && !r.html.includes("<script>"), r.html);
    assert.ok(r.text.includes(" { {email}} { {/list.shop.events}}") && !r.text.includes("ann@example.com"), r.text);
    const e2 = { subject: "s", html: "{{#list.shop.events}}<p>{{field.shop.note}} {{item.title}}</p>{{/list.shop.events}}", text: "t" };
    assert.equal(renderFlowEmail(e2, { name: null, fields: { "shop.note": "{{item.url}}" } }, { [REF]: ITEMS.slice(0, 1) }).html, "<p>&#123;{item.url}} Spring opening</p>");
    // An item field the item lacks fills nothing; an inherited name is not a field.
    assert.equal(withLists("{{#list.shop.events}}[{{item.constructor}}]{{/list.shop.events}}", { [REF]: [{}] }, true), "[]");
  });

  test("the approval frame's preview fills the lists and keeps the other placeholders", () => {
    assert.equal(withLists(LAYOUT_HTML, { [REF]: ITEMS.slice(0, 1) }, true), '<h1>News</h1><p><img src="https://example.com/img/spring.jpg" alt=""><a href="https://example.com/e/spring">Spring opening</a></p><p>Bye {{first_name|there}}</p>');
  });
});

describe("list providers in the manifest (issue #436)", () => {
  const withLists = (lists: unknown, actions: { name: string; kind: string }[] = [{ name: "events", kind: "query" }]) => {
    const b = bundle({ name: "shop", actions: [] });
    const m = JSON.parse(b["manifest.json"]);
    m.actions = actions.map((a) => ({ ...a, description: "x", inputSchema: { type: "object", additionalProperties: false, properties: {} } }));
    m.lists = lists;
    return validateBundle({ ...b, "manifest.json": JSON.stringify(m) }).errors.map((e) => `${e.path}: ${e.message}`).join("\n");
  };
  const ok = { name: "events", title: "Upcoming events", fields: [{ name: "title", type: "text" }, { name: "url", type: "url" }], max: 5, action: "events" };
  test("a list names one of the plugin's queries, typed fields and a max of 1 to 10", () => {
    assert.equal(withLists([ok]), "");
    assert.match(withLists([{ ...ok, action: "nope" }]), /\/lists\/0\/action: "nope" is not one of the plugin's actions/);
    assert.match(withLists([ok], [{ name: "events", kind: "command" }]), /must be a query/);
    assert.match(withLists([ok, ok]), /two lists are named events/);
    assert.match(withLists([{ ...ok, fields: [{ name: "a", type: "text" }, { name: "a", type: "url" }] }]), /two fields of list events are named a/);
    assert.match(withLists([{ ...ok, max: 11 }]), /\/lists\/0\/max/);
    assert.match(withLists([{ ...ok, fields: [{ name: "a", type: "html" }] }]), /\/lists\/0\/fields\/0\/type/);
    assert.match(withLists([{ ...ok, fields: [] }]), /\/lists\/0\/fields/);
  });
  test("the frozen declaration compares on what it says, not key order", () => {
    assert.ok(sameDecl(DECL, { action: "events", max: 5, fields: DECL.fields.map((f) => ({ type: f.type, name: f.name })), title: "Upcoming events", name: "events" }));
    assert.ok(!sameDecl(DECL, { ...DECL, max: 4 }));
    assert.ok(!sameDecl(DECL, { ...DECL, fields: [...DECL.fields, { name: "when", type: "text" }] }));
  });
});

describe("what a provider gives, checked (issue #436)", () => {
  test("text: hidden characters out, spaces folded, capped; url and image: https only", () => {
    const r = checkItems({ items: [{ title: "  <b>Big</b>\n news​‮ ", url: "https://example.com/n", image: "", extra: "dropped" }] }, DECL)!;
    assert.deepEqual(r, [{ title: "<b>Big</b> news", url: "https://example.com/n", image: "" }], "text stays text (escaped when filled); undeclared fields are dropped");
    const long = checkItems({ items: [{ title: "word ".repeat(200), url: "https://example.com/n" }] }, DECL)![0];
    assert.ok(Array.from(long.title).length <= TEXT_MAX && long.title.endsWith("…"));
    assert.deepEqual(checkItems({ items: [{ url: "https://example.com/n" }] }, DECL), [{ title: "", url: "https://example.com/n", image: "" }], "an absent field is empty");
  });

  test("text never carries a web address, so it never becomes a link (tracked or not)", () => {
    for (const [raw, want] of [
      ["Reset: http://evil.example.com/login", "Reset: [link removed]"],
      ["Go https://bank.example.com@evil.example.com/ now", "Go [link removed] now"],
      ["See www.evil.example.com/x today", "See [link removed] today"],
      ["Mail bank.example.com@evil.example.com", "Mail [link removed]"],
      ["HTTPS://EVIL.EXAMPLE.COM", "[link removed]"],
      ["ftp://files.example.com/a", "[link removed]"],
      ["A plain title: 10:30, a/b", "A plain title: 10:30, a/b"],
      ["Log in at evil.example.com/login", "Log in at [link removed]"],
      ["EVIL.COM/x", "[link removed]"],
      // Issue #442: two labels alone read as a name; with a path, a port,
      // "www." or a third label they are an address.
      ["Node.js tips", "Node.js tips"],
      ["ASP.NET guide", "ASP.NET guide"],
      ["Vue.js vs React", "Vue.js vs React"],
      ["Node.js? Yes.", "Node.js? Yes."],
      // Issue #449: a "?" or "#" right after a two-label name starts a query or
      // fragment; one followed by a space or the end is punctuation.
      ["evil.com?x=1", "[link removed]"],
      ["evil.com#x", "[link removed]"],
      ["go to evil.com?x=1 now", "go to [link removed] now"],
      ["Node.js?", "Node.js?"],
      ["Node.js#", "Node.js#"],
      ["Is it Node.js? Yes.", "Is it Node.js? Yes."],
      ["see evil.example/login", "see [link removed]"],
      ["evil.example:8443", "[link removed]"],
      ["www.evil.com", "[link removed]"],
      ["a.b.example", "[link removed]"],
      ["go to shop.evil.example now", "go to [link removed] now"],
      ["xn--80ak6aa92e.com/login", "[link removed]"],
      ["evil\u3002example\u3002com/x", "[link removed]"],
      ["evil\uFF0Eexample\uFF61com", "[link removed]"],
      ["10.0.0.1", "[link removed]"],
      ["see 192.168.1.1/admin now", "see [link removed] now"],
      ["http:/\\evil.example.com/a", "[link removed]"],
      ["//evil.example.com/x", "[link removed]"],
      // Issue #442: a browser reads a backslash in an address as "/", and a
      // host may be a number.
      ["\\\\evil.example.com\\x", "[link removed]"],
      ["go \\\\0x5db8d822\\x now", "go [link removed] now"],
      ["\\\\1572395042", "[link removed]"],
      ["//1572395042/x", "[link removed]"],
      ["//0x5db8d822", "[link removed]"],
      ["/\\0x5db8d822", "[link removed]"],
      ["\\/evil", "[link removed]"],
      ["https:\\\\evil.example.com", "[link removed]"],
      ["ftp:\\0x5db8d822", "[link removed]"],
      ["wss:/evil.example.com", "[link removed]"],
      ["a\\b and c/d", "a\\b and c/d"],
      ["Version 2.0 released", "Version 2.0 released"],
      ["Mr. Smith arrives", "Mr. Smith arrives"],
      ["e.g. this one", "e.g. this one"],
      ["Doors at 5.30 pm", "Doors at 5.30 pm"],
    ]) assert.equal(cleanText(raw), want, raw);
    const r = renderFlowEmail({ subject: "s", html: "{{#list.shop.events}}<p>{{item.title}}</p>{{/list.shop.events}}", text: "{{#list.shop.events}}{{item.title}}{{/list.shop.events}}" }, { name: null }, { [REF]: checkItems({ items: [{ title: "Reset: http://evil.example.com/login", url: "https://example.com/a" }] }, DECL)! });
    assert.ok(!/https?:\/\//.test(r.text) && !/https?:\/\//.test(r.html), r.text);
  });

  test("hostile addresses and wrong types leave the item out", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://example.com/a",
      "//example.com/a",
      "/relative",
      "https://user:pw@example.com/a",
      "https://example.com/a‮b",
      "https://example.com/​a",
      " https://example.com/a",
      `https://example.com/${"a".repeat(2100)}`,
      "vbscript:msgbox(1)",
    ]) {
      assert.deepEqual(checkItems({ items: [{ title: "x", url: bad }] }, DECL), [], `url ${JSON.stringify(bad).slice(0, 60)}`);
      assert.deepEqual(checkItems({ items: [{ title: "x", url: "https://example.com/a", image: bad }] }, DECL), [], `image ${JSON.stringify(bad).slice(0, 60)}`);
    }
    for (const scripted of ["click javascript:alert(1)", "data:text/html,x", "VBScript: x", "see DATA:image/svg+xml;base64,PHN2Zz4=", "data:,x", "\tdata:;base64,eA==", "\u0001data:text/html,x"]) assert.deepEqual(checkItems({ items: [{ title: scripted, url: "https://example.com/a" }] }, DECL), [], scripted);
    // Issue #442: "data:" in prose is not an address; the item stays, also
    // through the fill.
    for (const prose of ["Big data: trends", "Metadata: what it is", "Data : the new oil"]) {
      const kept = checkItems({ items: [{ title: prose, url: "https://example.com/a" }] }, DECL)!;
      assert.deepEqual(kept.map((x) => x.title), [prose], prose);
      assert.equal(withLists("{{#list.shop.events}}<p>{{item.title}}</p>{{/list.shop.events}}", { [REF]: kept }, true), `<p>${prose}</p>`, prose);
    }
    for (const wrong of [42, true, ["a"], { a: 1 }]) assert.deepEqual(checkItems({ items: [{ title: wrong, url: "https://example.com/a" }] }, DECL), [], JSON.stringify(wrong));
    assert.deepEqual(checkItems({ items: ["a string", null, 7, [1]] }, DECL), [], "items that are not objects");
    // Another host is fine for the kernel (a provider's own rule may be stricter).
    assert.equal(checkItems({ items: [{ title: "x", url: "https://www.example.com/a" }] }, DECL)!.length, 1);
  });

  test("too many items are cut at the declared max; anything but { items: [...] } of at most 64 KiB is a failed call", () => {
    const many = { items: Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, url: `https://example.com/${i}` })) };
    assert.deepEqual(checkItems(many, DECL)!.map((x) => x.title), ["T0", "T1", "T2", "T3", "T4"]);
    for (const notList of [null, "x", [], { items: "x" }, { list: [] }, 7]) assert.equal(checkItems(notList, DECL), null, JSON.stringify(notList));
    assert.equal(checkItems({ items: [{ title: "x".repeat(LIST_RESULT_MAX_BYTES), url: "https://example.com/a" }] }, DECL), null, "oversize");
  });
});

// A fake provider: what it gives, and how often it was called.
function provider(give: () => unknown) {
  const calls: FrozenList[] = [];
  const call: ListCall = async (l) => {
    calls.push(l);
    return give();
  };
  return { calls, call };
}
const ok = (titles: string[]) => () => ({ items: titles.map((t, i) => ({ title: t, url: `https://example.com/${i}` })) });

describe("the call and the cache (issue #436)", () => {
  test("one call serves many emails; after the TTL one caller calls again", async () => {
    const env = { DB: fakeD1() } as any;
    const p = provider(ok(["A", "B", "C", "D"]));
    const t0 = Date.parse("2026-12-21T10:00:00Z");
    const first = await listItems(env, DECL, { fresh: true, call: p.call, now: t0 });
    assert.deepEqual(first.items!.map((x) => x.title), ["A", "B", "C"], "the count");
    for (let i = 0; i < 20; i++) {
      const r = await listItems(env, { ...DECL, count: 2 }, { call: p.call, now: t0 + i * 1000 });
      assert.deepEqual(r.items!.map((x) => x.title), ["A", "B"]);
      assert.equal(r.from, "cache");
    }
    assert.equal(p.calls.length, 1, "20 emails, one call");
    const p2 = provider(ok(["New", "A"]));
    const later = await listItems(env, DECL, { call: p2.call, now: t0 + LIST_TTL_MS + 1 });
    assert.deepEqual(later.items!.map((x) => x.title), ["New", "A"]);
    assert.equal(p2.calls.length, 1);
  });

  test("a failed call uses the last good items; it is tried again only after a minute", async () => {
    const env = { DB: fakeD1() } as any;
    const t0 = Date.parse("2026-12-21T10:00:00Z");
    await listItems(env, DECL, { fresh: true, call: provider(ok(["Kept"])).call, now: t0 });
    const down = provider(() => {
      throw new Error("down");
    });
    const stale = t0 + LIST_TTL_MS + 1;
    for (let i = 0; i < 5; i++) {
      const r = await listItems(env, DECL, { call: down.call, now: stale + i * 1000 });
      assert.deepEqual(r.items!.map((x) => x.title), ["Kept"]);
    }
    assert.equal(down.calls.length, 1, "one failed call, not one per email");
    await listItems(env, DECL, { call: down.call, now: stale + LIST_RETRY_MS + 1 });
    assert.equal(down.calls.length, 2);
    // Something that is not a list is a failed call too.
    const odd = provider(() => ({ nope: 1 }));
    const r = await listItems(env, DECL, { call: odd.call, now: stale + 2 * LIST_RETRY_MS + 2 });
    assert.deepEqual(r.items!.map((x) => x.title), ["Kept"]);
    assert.match(r.error!, /did not return \{ items/);
  });

  test("items kept more than 7 days are not used when the provider fails: stale", async () => {
    const env = { DB: fakeD1() } as any;
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    await listItems(env, DECL, { fresh: true, call: provider(ok(["Old"])).call, now: t0 });
    const down = provider(() => Promise.reject(new Error("down")));
    const day6 = await listItems(env, DECL, { call: down.call, now: t0 + LIST_STALE_MS - 60_000 });
    assert.deepEqual(day6.items!.map((x) => x.title), ["Old"]);
    const day8 = await listItems(env, DECL, { call: down.call, now: t0 + LIST_STALE_MS + 2 * LIST_RETRY_MS });
    assert.deepEqual(day8.items, []);
    assert.equal(day8.why, "stale");
  });

  test("two emails at once with nothing kept: one call, the other waits for it", async () => {
    const env = { DB: fakeD1() } as any;
    let calls = 0;
    const slow: ListCall = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 300));
      return ok(["Raced"])();
    };
    const [a, b] = await Promise.all([listItems(env, DECL, { call: slow }), listItems(env, DECL, { call: slow })]);
    assert.equal(calls, 1);
    assert.deepEqual([a.items!.map((x) => x.title), b.items!.map((x) => x.title)], [["Raced"], ["Raced"]]);
    // A call slower than the wait: the other goes without, and says why.
    const env2 = { DB: fakeD1() } as any;
    // Started once the first call is under way, so the first holds the claim.
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const slower: ListCall = async () => {
      started();
      await new Promise((r) => setTimeout(r, 600));
      return ok(["Late"])();
    };
    const first = listItems(env2, DECL, { call: slower });
    await inFlight;
    const lost = await listItems(env2, DECL, { call: slower, waitMs: 200 });
    const won = await first;
    assert.deepEqual(won.items!.map((x) => x.title), ["Late"]);
    assert.deepEqual(lost.items, []);
    assert.equal(lost.why, "busy");
  });

  test("no items kept and the provider fails: no items (the section is left out); the ask gets null", async () => {
    const env = { DB: fakeD1() } as any;
    const down = provider(() => Promise.reject(new Error("down")));
    const r = await listItems(env, DECL, { call: down.call });
    assert.deepEqual(r.items, []);
    assert.equal(r.why, "failed");
    assert.equal((await listItems(env, DECL, { fresh: true, call: down.call })).items, null);
  });

  test("a changed declaration never gets the items kept for the old one", async () => {
    const env = { DB: fakeD1() } as any;
    await listItems(env, DECL, { fresh: true, call: provider(ok(["Old"])).call });
    const changed = { ...DECL, fields: [...DECL.fields, { name: "when", type: "text" as const }] };
    const down = provider(() => Promise.reject(new Error("down")));
    assert.deepEqual((await listItems(env, changed, { call: down.call })).items, []);
  });
});
