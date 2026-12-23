// One placeholder grammar (issue #463, contract/v0/placeholders.ts): the
// spelling and its aliases in every caller, and GATE.checkPlaceholders'
// check for an email a plugin fills itself. No kernel.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { checkPlaceholders, placeholderCheckOf, placeholderNames, unknownPlaceholders, type CheckRequest } from "../contract/v0/placeholders.ts";
import { emailProblems, renderFlowEmail, FLOW_SOURCES } from "../contract/v0/flow.ts";
import { renderInternal, templateProblem, usesEventFields } from "../contract/v0/internal.ts";

const req = (o: Partial<CheckRequest>): CheckRequest => ({ subject: "Hi", html: "", text: "Hello", names: ["first_name", "name", "email", "link"], event: null, purpose: "transactional", ...o });
const HOOK = { data: { link: "url", code: "text", details: "text" } as const, ownValues: ["link", "details"] };
const codes = (r: CheckRequest, row: typeof HOOK | null = HOOK, visitor = true) => checkPlaceholders(r, row, visitor).problems.map((p) => `${p.code} ${p.placeholder ?? ""}`.trim());

describe("one spelling, with the contact. aliases", () => {
  test("a flow takes {{contact.first_name}} as {{first_name}}, and fills it the same", () => {
    const e = { subject: "Hi {{contact.first_name|there}}", html: "<p>{{contact.name}} {{contact.email}}</p>", text: "{{contact.phone|no phone}}" };
    assert.deepEqual(emailProblems(e, "/e"), []);
    const out = renderFlowEmail(e, { name: "Ann Lee", email: "ann@example.com" });
    assert.equal(out.subject, "Hi Ann");
    assert.equal(out.html, "<p>Ann Lee ann@example.com</p>");
    assert.equal(out.text, "no phone");
    assert.deepEqual(placeholderNames("{{contact.name}} {{field.shop.vip}} {{event.a.b}}", FLOW_SOURCES), ["name", "field.shop.vip"]);
  });

  test("a notice to the team takes the bare names, {{first_name}} too", () => {
    assert.equal(templateProblem("New lead: {{name|someone}}", "{{first_name}} <{{email}}>, {{contact.phone|no phone}}"), null);
    const out = renderInternal({ subject: "New lead: {{first_name|someone}}", text: "{{name}} <{{email}}>" }, {}, { name: "Ann Lee", email: "ann@example.com", phone: null });
    assert.deepEqual(out, { subject: "New lead: Ann", text: "Ann Lee <ann@example.com>" });
    assert.equal(usesEventFields({ subject: "{{name}}", text: "{{contact.email}}" }), false);
  });

  test("negative: what one caller allows another refuses, and an unknown name everywhere", () => {
    // A notice has no contact fields and no lists; a flow's event is one name.
    assert.match(templateProblem("New", "{{field.shop.vip}}") ?? "", /the text has a placeholder opensignoff does not know/);
    assert.match(templateProblem("New", "{{#list.shop.posts}}x{{/list.shop.posts}}") ?? "", /does not know/);
    assert.match(emailProblems({ subject: "Hi", html: "<p>x</p>", text: "{{event.answers.message}}" }, "/e").map((p) => p.message).join(), /placeholders may be/);
    assert.match(emailProblems({ subject: "Hi", html: "<p>x</p>", text: "{{contact.age}}" }, "/e").map((p) => p.message).join(), /placeholders may be/);
    assert.deepEqual(unknownPlaceholders("text", "{{coupon}} {{ name }} {{business.name}} {{", { contact: true, business: true }), ["{{coupon}}", "{{"]);
  });

  test("a value that reads as a placeholder is never read again, in a notice as in a flow", () => {
    const out = renderInternal({ subject: "New", text: "From {{name}}" }, {}, { name: "{{business.name}}", email: null, phone: null });
    assert.equal(out.text, "From  { {business.name}}");
  });
});

describe("GATE.checkPlaceholders (a plugin's own email)", () => {
  test("its own names, the footer and the event's declared values pass", () => {
    assert.deepEqual(codes(req({ subject: "Your download, {{first_name|there}} ({{event.details}})", html: '<p><a href="{{event.link}}">download</a> <a href="https://example.com/p/{{event.code}}">page</a></p><p>{{business.name}}</p>', text: "{{link}} {{event.link}} {{event.code|none}}", event: "site-hooks.received" })), []);
    assert.deepEqual(codes(req({ html: '<p><a href="{{unsubscribe_url}}">unsubscribe</a></p>', purpose: "marketing" })), []);
  });

  test("negative: a name it does not fill, an alias it did not list, an event value without an event", () => {
    assert.deepEqual(codes(req({ text: "{{coupon}} {{contact.name}} {{event.link}}" })), ["unknown {{coupon}}", "unknown {{contact.name}}", "unknown {{event.link}}"]);
  });

  test("negative: the event's values: undeclared, none, text as an address or choosing its host, in a tag, a url in text or the subject, a visitor's value in the subject", () => {
    const ev = { event: "site-hooks.received" };
    assert.deepEqual(codes(req({ ...ev, text: "{{event.coupon}}" })), ["event.undeclared {{event.coupon}}"]);
    assert.deepEqual(codes(req({ event: "crm.contact.tagged", text: "{{event.link}}" }), { data: undefined, ownValues: [] } as never, false), ["event.none {{event.link}}"]);
    assert.deepEqual(codes(req({ ...ev, text: "{{event.link}}" }), null), ["event.unknown {{event.link}}"]);
    assert.deepEqual(codes(req({ ...ev, html: '<a href="{{event.code}}">x</a>' })), ["event.address {{event.code}}"]);
    assert.deepEqual(codes(req({ ...ev, html: '<a href="https://{{event.code}}/x">x</a>' })), ["event.address {{event.code}}"]);
    for (const html of ['<a href=https://example.com/?q={{event.code}}>open</a>', '<p style="background:url({{event.link}})">x</p>', '<img srcset="{{event.link}} 2x">', "<style>p{background:url({{event.link}})}</style>"]) {
      assert.ok(codes(req({ ...ev, html })).includes(`place ${/code/.test(html) ? "{{event.code}}" : "{{event.link}}"}`), html);
    }
    assert.deepEqual(codes(req({ ...ev, html: "<p>{{event.link}}</p>" })), ["event.url-text {{event.link}}"]);
    assert.deepEqual(codes(req({ ...ev, subject: "Hi {{event.code}}" })), ["event.subject {{event.code}}"]);
    assert.deepEqual(codes(req({ ...ev, subject: "Hi {{event.link}}" })), ["event.url-subject {{event.link}}"]);
  });

  test("negative: the footer's rules, and an html part the scan cannot read", () => {
    assert.deepEqual(codes(req({ html: '<a href="{{unsubscribe_url}}">x</a>' })), ["footer"]);
    assert.deepEqual(codes(req({ html: "<p>{{unsubscribe_url}}</p>", purpose: "marketing" })), ["footer"]);
    assert.deepEqual(codes(req({ html: '<p title="{{business.name}}">x</p>' })), ["footer"]);
    assert.deepEqual(codes(req({ subject: "{{business.name}}" })), ["unknown {{business.name}}"]);
    assert.deepEqual(codes(req({ event: "site-hooks.received", html: '<p>{{event.code}}<a href="x>' })), ["html"]);
  });

  test("negative: a fixed host only when it is one: http or https, a plain host, no \\, &, % or @ before the value", () => {
    const ev = { event: "site-hooks.received" };
    assert.deepEqual(codes(req({ ...ev, html: '<a href="https://example.com/p/{{event.code}}">x</a>' })), []);
    assert.deepEqual(codes(req({ ...ev, html: '<a href="HTTP://example.com:8080/?q={{event.code}}">x</a>' })), []);
    assert.deepEqual(codes(req({ ...ev, html: '<a href="https://example.com/?a=1&amp;b={{event.code}}">x</a>' })), [], "&amp; is allowed");
    for (const href of ["https://example.com/?a=1&amp;&sol;b={{event.code}}", "https://example.com/?a=1&AMP;b={{event.code}}", "https://example.com/?a=1&amp b={{event.code}}", "https://\\/{{event.code}}", "https://&sol;/{{event.code}}", "https://&Tab;/{{event.code}}", "javascript://x/{{event.code}}", "https://example.com/a&b={{event.code}}", "https://example.com/%2F{{event.code}}", "https://user@example.com/{{event.code}}", "https://exa mple.com/{{event.code}}", "//example.com/{{event.code}}"]) {
      assert.deepEqual(codes(req({ ...ev, html: `<a href="${href}">x</a>` })), ["event.address {{event.code}}"], href);
    }
  });

  test("places: where each event value of the html sits, by the kernel's reading", () => {
    const html = '<a title=">" href="https://example.com/p/{{event.code}}">x</a><a href="{{event.link}}">y</a><p>{{event.details}}</p><p style="{{event.code}}">z</p>';
    const r = checkPlaceholders(req({ event: "site-hooks.received", html }), HOOK, true);
    assert.deepEqual(r.places.map((p) => [p.placeholder, p.where, html.startsWith(p.placeholder, p.at)]), [
      ["{{event.code}}", "path", true],
      ["{{event.link}}", "href", true],
      ["{{event.details}}", "text", true],
      ["{{event.code}}", "bad", true],
    ]);
    assert.deepEqual(checkPlaceholders(req({ html }), HOOK, true).places, [], "no event, no places");
  });

  test("negative: an event the catalogue does not list is reported in the part that uses it", () => {
    const r = checkPlaceholders(req({ event: "nobody.thing", subject: "Hi {{event.a}}", html: "<p>{{event.b}}</p>", text: "{{event.c}}" }), null, true);
    assert.deepEqual(r.problems.map((p) => [p.code, p.part, p.placeholder]), [["event.unknown", "subject", "{{event.a}}"], ["event.unknown", "text", "{{event.c}}"], ["event.unknown", "html", "{{event.b}}"]]);
  });

  test("negative: the request's shape", () => {
    assert.match(String(placeholderCheckOf(null)), /the request is/);
    assert.match(String(placeholderCheckOf({ subject: "x", names: ["Link"] })), /names is a list/);
    assert.match(String(placeholderCheckOf({ subject: "x", purpose: "internal" })), /purpose is/);
    assert.match(String(placeholderCheckOf({ subject: "x", to: "a@example.com" })), /unexpected "to"/);
    assert.match(String(placeholderCheckOf({ subject: "x", text: "{{a}}".repeat(501) })), /at most 500 placeholders/);
    assert.match(String(placeholderCheckOf({ subject: "x", event: 3 })), /<plugin>\.<event>/);
    assert.deepEqual(placeholderCheckOf({ subject: "x" }), { subject: "x", html: "", text: "", names: [], event: null, purpose: "transactional" });
  });
});
