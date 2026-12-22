// Issue #460: {{event.<name>}} in flow emails, without a Worker: the template
// rules, the checks against the trigger event's declared values, the fill
// (contract/v0/flow.ts) with the kernel's text cleaning (worker/kernel/
// lists.ts cleanText), and the card's words. Every address is on example.com.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emailProblems, eventOwnValues, eventUses, eventValueProblems, eventValuesCardText, eventValueTypes, eventValueWords, flowProblems, renderFlowEmail, withLists, type EventValues, type FrozenFlowSteps } from "../contract/v0/flow.ts";
import { cleanText, httpsAddress } from "../worker/kernel/lists.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { bundle } from "./kit.ts";

const HTML = '<p>Hi {{first_name|there}}, about {{event.topic|your request}}.</p><p><a href="{{event.link}}">Open it</a> or <a href="https://example.com/help">get help</a>.</p><p>Seats: {{event.seats|some}}</p>';
const TEXT = "Hi {{first_name|there}}, about {{event.topic|your request}}.\nOpen it: {{event.link}}\nSeats: {{event.seats|some}}";
const EMAIL = { subject: "About {{event.topic|your request}}", html: HTML, text: TEXT };
const DECL = { topic: "text", link: "url", seats: "number" } as const;
const flowOf = (...emails: { subject: string; html: string; text: string }[]): FrozenFlowSteps => ({
  steps: [...emails.map((e, i) => ({ id: `s${i}`, send: { template: `t${i}`, ...e }, next: i + 1 < emails.length ? `s${i + 1}` : "done" })), { id: "done", end: true as const }],
});
const values = (v: Record<string, string | number>): EventValues =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, { type: DECL[k as keyof typeof DECL], value: DECL[k as keyof typeof DECL] === "text" ? cleanText(String(x)) : String(x), own: true }]));

describe("the template rules", () => {
  test("{{event.<name>}} is a placeholder in the subject, the html and the text, with a fallback", () => {
    assert.deepEqual(emailProblems(EMAIL, "/e"), []);
    assert.deepEqual(flowProblems(flowOf(EMAIL), { frozen: true }), []);
    assert.deepEqual(emailProblems({ subject: "s", html: "<p>{{event.}}</p>", text: "t" }, "/e").length, 1, "a name is needed");
    assert.match(emailProblems({ subject: "s", html: "<p>{{event.1x}}</p>", text: "t" }, "/e")[0].message, /\{\{event\.<name>\}\}/);
  });

  test("an event value outside text and a whole href or src is refused", () => {
    const bad = (html: string) => emailProblems({ subject: "s", html, text: "t" }, "/e").map((p) => p.message).join("\n");
    assert.match(bad('<a href="https://example.com/{{event.link}}">x</a>'), /\{\{event\.link\}\} is in href, but not as its whole value/);
    assert.match(bad('<p style="{{event.topic}}">x</p>'), /in the attribute style/);
    assert.match(bad('<a onclick="{{event.topic}}">x</a>'), /in the attribute onclick/);
    assert.match(bad("<script>{{event.topic}}</script>"), /inside <script>/);
    assert.match(bad("<!-- {{event.topic}} -->"), /inside an HTML comment/);
    assert.match(bad('<link href="{{event.link}}">'), /only <a href>, <area href> and <img src>/);
    assert.match(bad("<svg></svg><p>{{event.topic}}</p>"), /an html part with an event value may not hold <svg>/);
    assert.equal(bad('<img src="{{event.link}}" alt=""><area href="{{event.link}}">'), "");
  });
});

describe("the ask's checks against the event's declaration", () => {
  test("declared names pass; their types are frozen", () => {
    assert.deepEqual(eventValueProblems(flowOf(EMAIL), "shop.booked", DECL, ["topic"]), []);
    assert.deepEqual(eventValueTypes(flowOf(EMAIL), DECL), { topic: "text", link: "url", seats: "number" });
    assert.deepEqual(eventValueTypes(flowOf({ subject: "s", html: "<p>{{event.anything}}</p>", text: "t" }), { "*": "text" }), { anything: "text" });
  });

  test("an undeclared name is refused, and any name when the event carries none", () => {
    const f = flowOf({ subject: "s", html: "<p>{{event.coupon}}</p>", text: "t" });
    assert.deepEqual(eventValueProblems(f, "shop.booked", DECL).map((p) => p.message), ["{{event.coupon}} is not a value the event shop.booked carries; it carries {{event.topic}} (text), {{event.link}} (url), {{event.seats}} (number)"]);
    assert.match(eventValueProblems(f, "crm.contact.created", undefined)[0].message, /carries no values/);
    assert.equal(eventValueProblems(f, "shop.booked", DECL)[0].path, "/steps/0/send");
  });

  test("a url outside an href or src (or the plain text) is refused, and a text or number as an address", () => {
    const msgs = (e: { subject: string; html: string; text: string }) => eventValueProblems(flowOf(e), "shop.booked", DECL).map((p) => p.message).join("\n");
    assert.match(msgs({ subject: "{{event.link}}", html: "<p>x</p>", text: "t" }), /cannot go in the subject/);
    assert.match(msgs({ subject: "s", html: "<p>{{event.link}}</p>", text: "t" }), /may stand only as the whole quoted href/);
    assert.match(msgs({ subject: "s", html: '<a href="{{event.topic}}">x</a>', text: "t" }), /is text, so it cannot be a link's or an image's address/);
    assert.match(msgs({ subject: "s", html: '<img src="{{event.seats}}" alt="">', text: "t" }), /is a number, so it cannot/);
    assert.equal(msgs({ subject: "s", html: "<p>x</p>", text: "Go to {{event.link}}" }), "", "a url in the plain-text part is the link");
  });

  test("an event a visitor can cause: only the emitter's own values may go in a subject (issue #460, A2)", () => {
    const f = flowOf(EMAIL);
    assert.deepEqual(eventValueProblems(f, "shop.booked", DECL, ["link"]).map((p) => p.message), [
      "{{event.topic}} cannot go in the subject: whoever caused the shop.booked event (a website visitor, for example) may have typed it, and a subject is read before the email is opened. A subject may use only a value the emitting plugin makes itself (its manifest's events.emits[].ownValues); put this one in the html or the text",
    ]);
    assert.match(eventValueProblems(f, "form.sent", { "*": "text" }).map((p) => p.message).join("\n"), /\{\{event\.topic\}\} cannot go in the subject: whoever caused the form\.sent event/);
    assert.deepEqual(eventValueProblems(f, "shop.booked", DECL, ["topic"]), [], "an own value may");
    assert.deepEqual(eventValueProblems(f, "crm.contact.tagged", DECL), [], "an event no visitor causes is unchanged");
    assert.deepEqual(eventValueProblems(flowOf({ subject: "s", html: HTML, text: TEXT }), "shop.booked", DECL), [], "the body takes any declared value");
    assert.deepEqual(eventOwnValues(f, "shop.booked", ["topic", "nope"]), ["topic"]);
    assert.deepEqual(eventOwnValues(f, "crm.contact.tagged"), ["link", "seats", "topic"]);
  });

  test("at send a subject never shows a value not frozen as the emitter's own", () => {
    const r = renderFlowEmail(EMAIL, { name: null }, {}, { topic: { type: "text", value: "Typed by someone" } });
    assert.equal(r.subject, "About your request", "the fallback, never the value");
    assert.ok(r.html.includes("about Typed by someone."), "the body still has it");
    assert.equal(renderFlowEmail(EMAIL, { name: null }, {}, { topic: { type: "text", value: "Pottery", own: true } }).subject, "About Pottery");
  });

  test("eventUses finds each name once, with where it stands", () => {
    const u = eventUses(flowOf(EMAIL, { subject: "s", html: '<a href="{{event.link}}">y</a>', text: "t" }));
    assert.deepEqual([...u.keys()].sort(), ["link", "seats", "topic"]);
    assert.equal(u.get("topic")!.subject, true);
    assert.deepEqual(u.get("link")!.places.map((p) => p.where), ["href", "href"]);
    assert.equal(u.get("link")!.at, "/steps/0/send");
  });
});

describe("the fill", () => {
  test("a text and a url value: escaped text, a link's address, one subject line", () => {
    const r = renderFlowEmail(EMAIL, { name: "Ann Lee" }, {}, values({ topic: "Tom's <b>party</b>\nnext week", link: "https://example.com/b/1?x=1&y=2", seats: 4 }));
    assert.equal(r.subject, "About Tom's <b>party</b> next week", "plain text on one line (the email's subject is not html)");
    assert.equal(r.html, '<p>Hi Ann, about Tom&#39;s &#60;b&#62;party&#60;/b&#62; next week.</p><p><a href="https://example.com/b/1?x=1&#38;y=2">Open it</a> or <a href="https://example.com/help">get help</a>.</p><p>Seats: 4</p>');
    assert.equal(r.text, "Hi Ann, about Tom's <b>party</b> next week.\nOpen it: https://example.com/b/1?x=1&y=2\nSeats: 4");
  });

  test("a text value never works as a link: addresses removed, script addresses dropped", () => {
    const r = renderFlowEmail(EMAIL, { name: null }, {}, values({ topic: "see https://evil.example.com/login or www.evil.example.com", link: "https://example.com/ok" }));
    assert.equal(r.subject, "About see [link removed] or [link removed]");
    assert.ok(!/evil/.test(r.html + r.text), r.html);
    const js = renderFlowEmail(EMAIL, { name: null }, {}, { topic: { type: "text", value: "javascript:alert(1)" } });
    assert.ok(!/javascript/i.test(js.html + js.text + js.subject), "a script address is left out everywhere");
    assert.equal(js.subject, "About your request", "then the fallback");
  });

  test("a missing value uses the fallback, else nothing; an href without a url drops the link and keeps its text", () => {
    const r = renderFlowEmail(EMAIL, { name: null }, {}, {});
    assert.equal(r.subject, "About your request");
    assert.equal(r.html, '<p>Hi there, about your request.</p><p>Open it or <a href="https://example.com/help">get help</a>.</p><p>Seats: some</p>');
    assert.equal(r.text, "Hi there, about your request.\nOpen it: \nSeats: some");
    const fb = renderFlowEmail({ subject: "s", html: '<a class="b" href="{{event.link|https://example.com/x}}">Go</a> <area href="{{event.link}}" alt="a"> <a href="{{event.link|not a link}}">Stay</a>', text: "t" }, { name: null }, {}, {});
    assert.equal(fb.html, '<a class="b" href="https://example.com/x">Go</a>  Stay');
  });

  test("a url is filled only where the html allows it, and only an http or https address", () => {
    const e = { subject: "s", html: '<p>{{event.link}}</p><a href="{{event.link}}">a</a><img src="{{event.link}}" alt="">', text: "t" };
    assert.equal(renderFlowEmail(e, { name: null }, {}, { link: { type: "url", value: "http://example.com/a" } }).html, '<p></p><a href="http://example.com/a">a</a><img src="http://example.com/a" alt="">');
    assert.equal(renderFlowEmail(e, { name: null }, {}, { link: { type: "url", value: "javascript:alert(1)" } }).html, '<p></p>a<img src="" alt="">');
    const t = { subject: "s", html: '<a href="{{event.topic}}">a</a>', text: "t" };
    assert.equal(renderFlowEmail(t, { name: null }, {}, { topic: { type: "text", value: "https://example.com/x" } }).html, "a", "a text value is never an address");
  });

  test("the filled subject stays one line of at most 200 characters", () => {
    const r = renderFlowEmail({ subject: "Re: {{event.topic}}", html: "<p>x</p>", text: "x" }, { name: null }, {}, values({ topic: "word ".repeat(100) }));
    assert.equal(r.subject.length, 200);
    assert.ok(!/[\r\n]/.test(r.subject));
  });

  test("values are put in once and never read again", () => {
    const r = renderFlowEmail({ subject: "{{event.topic}}", html: "<p>{{event.topic}} {{first_name}}</p>", text: "{{event.topic}}" }, { name: "{{event.topic}}" }, {}, { topic: { type: "text", value: "{{email}} {{event.topic}}", own: true } });
    assert.equal(r.subject, " { {email}} { {event.topic}}", "its braces broken (issue #477)");
    assert.equal(r.html, "<p>&#123;{email}} &#123;{event.topic}} </p>");
  });

  test("with a list section: items and event values in one pass, inside and around the section", () => {
    const html = '<h1>{{event.topic}}</h1>{{#list.shop.events}}<p><a href="{{item.url}}">{{item.title}}</a> for {{event.topic}}</p>{{/list.shop.events}}<p><a href="{{event.link}}">More</a></p>';
    const out = withLists(html, { "shop.events": [{ title: "{{event.topic}}", url: "https://example.com/e" }] }, true, (x) => x, { topic: { type: "text", value: "Fish & chips" }, link: { type: "url", value: "https://example.com/m" } });
    assert.equal(out, '<h1>Fish &#38; chips</h1><p><a href="https://example.com/e">&#123;{event.topic}}</a> for Fish &#38; chips</p><p><a href="https://example.com/m">More</a></p>');
    assert.equal(withLists(html, {}, true), '<h1>{{event.topic}}</h1><p><a href="{{event.link}}">More</a></p>', "without values (the card's frame) the placeholders stay");
  });
});

describe("the kernel's url check", () => {
  test("an event's url may be http or https, never with a user name or password", () => {
    assert.equal(httpsAddress("http://example.com/a", true), "http://example.com/a");
    assert.equal(httpsAddress("http://example.com/a"), null, "a list's url stays https only");
    for (const bad of ["https://bank.example@evil.example/x", "https://user:pw@example.com/", "http://a:@example.com/", "ftp://example.com/"]) assert.equal(httpsAddress(bad, true), null, bad);
  });
});

describe("the card's words", () => {
  test("each value in plain words, and who typed them", () => {
    assert.equal(eventValueWords("link", "url"), "{{event.link}}: the link the event carries as link");
    assert.equal(eventValueWords("topic", "text"), "{{event.topic}}: the text the event carries as topic");
    assert.equal(eventValueWords("ref", "text", true), "{{event.ref}}: the text the event carries as ref (made by the plugin that emits the event, so a subject may use it)");
    assert.match(eventValuesCardText("shop.booked"), /Whoever caused the event \(a website visitor, for example\) typed them.*only those may go in a subject/);
    assert.match(eventValuesCardText("form.sent"), /Whoever caused the event/);
    assert.doesNotMatch(eventValuesCardText("crm.contact.tagged"), /Whoever caused/);
  });
});

describe("the manifest's ownValues (issue #460)", () => {
  const withEvent = (extra: Record<string, unknown>) =>
    bundle({ name: "own-v", scopes: ["events.emit"], events: { emits: [{ type: "own-v.booked", description: "A booking.", payloadSchema: { type: "object", properties: { contactId: { type: "string" } }, required: ["contactId"] }, readScopes: ["crm.contacts.read"], contact: "contactId", data: { link: "url", note: "text" }, ...extra }] } });
  const errs = (b: Record<string, string>) => validateBundle(b).errors.map((e) => `${e.code} ${e.path} ${e.message}`).join("\n");
  test("a subset of the event's data passes", () => {
    assert.equal(errs(withEvent({ ownValues: ["link"] })), "");
  });
  test("a value the data does not declare, a repeat, or no data at all is refused", () => {
    assert.match(errs(withEvent({ ownValues: ["link", "code"] })), /manifest\.event-data \/events\/emits\/0\/ownValues ownValues names "code", which is not a value in the event's data/);
    assert.match(errs(withEvent({ ownValues: ["link", "link"] })), /schema\.uniqueItems \/events\/emits\/0\/ownValues/);
    assert.match(errs(withEvent({ data: undefined, ownValues: ["link"] })), /manifest\.event-data .*declares no data/);
  });
});
