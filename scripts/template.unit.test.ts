// Issue #159: the logic-less template renderer (src/shell/template.ts), the
// one the kernel, the preview and the approval card all run.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { looksLikeLink, readTemplateMessage, renderFromVars, renderTemplate, TemplateError, templateVersionProblem, type RenderContext } from "../src/shell/template.ts";

const ctx = (o: Partial<RenderContext> = {}): RenderContext => ({
  contact: { name: "Jane Doe" },
  business: { name: "Nail Studio", address: "1 Main St, Example City" },
  values: {},
  ...o,
});
const refused = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: unknown) => e instanceof TemplateError && re.test(e.message));

describe("rendering", () => {
  test("kernel and plugin placeholders, with and without spaces, in subject and body", () => {
    const r = renderTemplate(
      { subject: "{{contact.firstName}}, your {{ values.service }} at {{ business.name }}", body: "Hi {{ contact.firstName }},\nshade {{values.shade}}.\n{{ business.address }}" },
      ctx({ values: { service: "manicure", shade: "Ruby Red" } }),
    );
    assert.equal(r.subject, "Jane, your manicure at Nail Studio");
    assert.equal(r.body, "Hi Jane,\nshade Ruby Red.\n1 Main St, Example City");
    assert.deepEqual(
      r.vars.map((v) => [v.tag, v.value, v.source]),
      [
        ["contact.firstName", "Jane", "contact"],
        ["values.service", "manicure", "plugin"],
        ["business.name", "Nail Studio", "business"],
        ["values.shade", "Ruby Red", "plugin"],
        ["business.address", "1 Main St, Example City", "business"],
      ],
    );
  });

  test("a value holding HTML or template syntax is inserted as text, once", () => {
    const r = renderTemplate({ body: "Shade: {{ values.shade }}" }, ctx({ values: { shade: "<b>Red</b> {{ x }} <script>x</script>" } }));
    assert.equal(r.body, "Shade: <b>Red</b> {{ x }} <script>x</script>");
  });

  test("a default is used when the value is missing or empty", () => {
    assert.equal(renderTemplate({ body: "Hi {{ contact.firstName | there }}" }, ctx({ contact: { name: null } })).body, "Hi there");
    assert.equal(renderTemplate({ body: "Hi {{ contact.name|friend }}" }, ctx({ contact: { name: "" } })).body, "Hi friend");
    const r = renderTemplate({ body: "{{ values.x | none }}" }, ctx({ values: { x: "" } }));
    assert.equal(r.body, "none");
    assert.equal(r.vars[0].source, "default");
    assert.equal(renderTemplate({ body: "From {{ business.name | us }}" }, ctx({ business: null })).body, "From us");
  });

  test("missing values without a default refuse the message", () => {
    refused(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: null } })), /contact has no name/);
    refused(() => renderTemplate({ body: "{{ values.typo }}" }, ctx({ values: { other: "x" } })), /no value named typo/);
    refused(() => renderTemplate({ body: "{{ values.x }}" }, ctx({ values: { x: "" } })), /is empty/);
    refused(() => renderTemplate({ body: "{{ business.name }}" }, ctx({ business: null })), /Settings, Business/);
  });

  test("logic-less: sections, raw output, unknown names and unclosed tags are refused", () => {
    for (const body of ["{{#values.x}}y{{/values.x}}", "{{^x}}", "{{> partial}}", "{{! comment }}", "{{& values.x}}", "{{{ values.x }}}", "{{ contact.email }}", "{{ values }}", "{{ values.x ", "{{ values.x\n}}", "{{}}", "{{ business.name | }}", "{{ values.x | a{b }}"]) {
      assert.throws(() => renderTemplate({ body }, ctx({ values: { x: "1" } })), TemplateError, body);
    }
    // A lone closing brace pair is text.
    assert.equal(renderTemplate({ body: "a }} b" }, ctx()).body, "a }} b");
  });

  test("contact.fields.<key> reads the sending plugin's own declared fields (#168)", () => {
    refused(() => renderTemplate({ body: "{{ contact.fields.birthday }}" }, ctx()), /not one of this plugin's contact fields/);
    const fields = { nailShade: "coral", tier: null };
    refused(() => renderTemplate({ body: "{{ contact.fields.birthday }}" }, ctx({ fields })), /not one of this plugin's contact fields/);
    const r = renderTemplate({ body: "Your shade: {{ contact.fields.nailShade }}, {{ contact.fields.tier | no tier yet }}." }, ctx({ fields }));
    assert.equal(r.body, "Your shade: coral, no tier yet.");
    assert.deepEqual(r.vars.map((v) => [v.name, v.source]), [["contact.fields.nailShade", "contact"], ["contact.fields.tier", "default"]]);
    refused(() => renderTemplate({ body: "{{ contact.fields.tier }}" }, ctx({ fields })), /no value for tier/);
    refused(() => renderTemplate({ body: "{{ contact.fields.nailShade }}" }, ctx({ fields: { nailShade: "see example.com" } })), /link or an address/);
  });

  test("a value is one line of plain text: no line break, control or hidden character, at most 500 characters", () => {
    for (const v of ["a\nb", "a\rb", "a\tb", "a\u0000b", "a‮b", "a​b", "x".repeat(501)]) {
      assert.throws(() => renderTemplate({ subject: "S {{ values.v }}", body: "b" }, ctx({ values: { v } })), TemplateError, JSON.stringify(v));
    }
    refused(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: "Jane‮Doe" } })), /contact's name/);
    refused(() => renderTemplate({ subject: "a\nb", body: "x" }, ctx()), /one line/);
  });

  test("values: at most 20, names a letter then letters, digits or _, strings only", () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`v${i}`, "x"]));
    refused(() => renderTemplate({ body: "x" }, ctx({ values: many })), /more than 20/);
    refused(() => renderTemplate({ body: "x" }, ctx({ values: { "1x": "y" } })), /not a value name/);
    refused(() => renderTemplate({ body: "x" }, ctx({ values: { x: 3 as unknown as string } })), /must be a string/);
  });

  test("the rendered text keeps a message's limits", () => {
    refused(() => renderTemplate({ body: `${"y".repeat(9_900)} {{ values.a }}` }, ctx({ values: { a: "z".repeat(200) } })), /1 to 10000/);
    refused(() => renderTemplate({ subject: `${"s".repeat(150)}{{ values.a }}`, body: "b" }, ctx({ values: { a: "t".repeat(60) } })), /longer than 200/);
  });
});

describe("a placeholder never goes into a link", () => {
  test("a value that is or holds a link or an address is refused", () => {
    for (const v of ["https://evil.example", "see http://x.example/a", "www.evil.example", "evil.example", "me@evil.example", "mailto:me", "javascript:alert(1)", "tel:+15550001111", "ftp://x"]) {
      assert.throws(() => renderTemplate({ body: "Shade {{ values.v }} today" }, ctx({ values: { v } })), (e: unknown) => e instanceof TemplateError && /never goes into a link/.test(e.message), v);
    }
  });

  test("a placeholder inside or touching a link in the template is refused", () => {
    for (const body of ["Book at https://example.com/book?ref={{ values.ref }}", "https://{{ values.host }}/x", "Visit example.com/{{ values.page }} now", "Mail {{ values.user }}@example.com", "{{ values.a }}{{ values.b }}"]) {
      assert.throws(() => renderTemplate({ body }, ctx({ values: { ref: "abc", host: "abc", page: "abc", user: "abc", a: "www", b: ".evil.example" } })), TemplateError, body);
    }
  });

  test("a contact's name that looks like a domain is refused too (inbound text), and the refusal never quotes it", () => {
    refused(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: "evil.example" } })), /never goes into a link/);
    // A plugin without crm.contacts.read must not learn the name from the error.
    for (const body of ["a.bc/{{ contact.name }}", "Hi {{ contact.name }}"]) {
      for (const name of ["Jane Doe", "jane.example", "Jane‮Doe"]) {
        try {
          renderTemplate({ body }, ctx({ contact: { name } }));
        } catch (e) {
          assert.ok(e instanceof TemplateError);
          assert.ok(!e.message.includes("Jane") && !e.message.includes("jane"), e.message);
        }
      }
    }
  });

  test("domain names in any script are links", () => {
    for (const v of ["café.example", "пример.рф", "例え.テスト", "mañana.es"]) {
      assert.throws(() => renderTemplate({ body: "Shade {{ values.v }}" }, ctx({ values: { v } })), TemplateError, v);
    }
    assert.equal(renderTemplate({ body: "Hi {{ contact.firstName }}" }, ctx({ contact: { name: "José María" } })).body, "Hi José");
  });

  test("links in the template text itself, apart from placeholders, are the plugin's and allowed", () => {
    const r = renderTemplate({ body: "Hi {{ contact.firstName }}, book again at https://example.com/book?utm_source=email (ref {{ values.ref }})." }, ctx({ values: { ref: "A12" } }));
    assert.equal(r.body, "Hi Jane, book again at https://example.com/book?utm_source=email (ref A12).");
  });

  test("ordinary text is not a link", () => {
    for (const s of ["Jane,", "Ruby Red.", "3.50", "e.g.", "10a.m.", "(ref", "Mrs.", "O'Brien"]) assert.equal(looksLikeLink(s), false, s);
    for (const s of ["a.example", "x@y", "http://a", "www.a", "mailto:x", "St.John"]) assert.equal(looksLikeLink(s), true, s);
  });

  test("fullwidth and ideographic characters that mail clients read as an at sign or a full stop are caught (issue #190)", () => {
    for (const s of ["x＠y", "a．example", "a。example", "a｡example", "ｗｗｗ．example", "ｈｔｔｐ：//a"]) assert.equal(looksLikeLink(s), true, s);
    assert.throws(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: "jane＠example" } })), TemplateError);
    assert.throws(() => renderTemplate({ body: "Shade {{ values.v }}" }, ctx({ values: { v: "evil。example" } })), TemplateError);
  });

  test("business values are the Owner's own and may be a web address", () => {
    assert.equal(renderTemplate({ body: "{{ business.address }}" }, ctx({ business: { name: "N", address: "example.com" } })).body, "example.com");
  });
});

describe("a value that fails the rules uses the default (issue #190)", () => {
  test("a contact name that looks like a link, or hides characters, gives the default, and no refusal either way tells which", () => {
    for (const name of ["evil.example", "x@y.example", "Jane‮Doe", "Jane\u0001x", "x".repeat(501)]) {
      const r = renderTemplate({ subject: "Hi {{ contact.firstName | there }}", body: "Dear {{ contact.name | customer }}, see you soon." }, ctx({ contact: { name } }));
      assert.equal(r.subject, "Hi there", name);
      assert.equal(r.body, "Dear customer, see you soon.", name);
      assert.deepEqual(r.vars.map((v) => [v.tag, v.value, v.source]), [["contact.firstName|there", "there", "default"], ["contact.name|customer", "customer", "default"]], name);
    }
    // Without a default it is refused, as before.
    refused(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: "evil.example" } })), /never goes into a link/);
    refused(() => renderTemplate({ body: "Hi {{ contact.name }}" }, ctx({ contact: { name: "Jane‮Doe" } })), /contact's name/);
  });

  test("a plugin value that fails the rules gives the default; with none, the message is refused", () => {
    for (const v of ["a\nb", "a‮b", "evil.example", "x@y.example", "x".repeat(501)]) {
      const r = renderTemplate({ body: "Shade: {{ values.shade | house blend }}" }, ctx({ values: { shade: v } }));
      assert.equal(r.body, "Shade: house blend", JSON.stringify(v));
      assert.equal(r.vars[0].source, "default");
      assert.throws(() => renderTemplate({ body: "Shade: {{ values.shade }}" }, ctx({ values: { shade: v } })), TemplateError, JSON.stringify(v));
    }
    // Other values in the same message are used as given.
    assert.equal(renderTemplate({ body: "{{ values.a | A }} {{ values.b | B }}" }, ctx({ values: { a: "evil.example", b: "fine" } })).body, "A fine");
  });

  test("one placeholder has one value in the subject and the body, and the card's check agrees", () => {
    const t = { subject: "Hi {{ contact.firstName | there }}", body: "{{ contact.firstName | there }} and {{ values.v }}" };
    const c = ctx({ contact: { name: "ok.example" }, values: { v: "fine" } });
    const r = renderTemplate(t, c);
    assert.equal(r.subject, "Hi there");
    assert.equal(r.body, "there and fine");
    assert.deepEqual(renderFromVars(t, r.vars), { subject: r.subject, body: r.body });
  });

  test("a value that is fine is still used", () => {
    assert.equal(renderTemplate({ body: "Hi {{ contact.firstName | there }}" }, ctx()).body, "Hi Jane");
  });
});

describe("the card's check and the message shape", () => {
  test("the template rendered again from the stored values gives the same message", () => {
    const t = { subject: "For {{ contact.firstName | you }}", body: "Shade {{ values.shade }} at {{ business.name }}" };
    const r = renderTemplate(t, ctx({ values: { shade: "<i>Coral</i>" } }));
    assert.deepEqual(renderFromVars(t, r.vars), { subject: r.subject, body: r.body });
    // A value changed after rendering no longer matches.
    const changed = r.vars.map((v) => (v.name === "values.shade" ? { ...v, value: "Teal" } : v));
    assert.notEqual(renderFromVars(t, changed)?.body, r.body);
    // A placeholder with no stored value cannot be rendered.
    assert.equal(renderFromVars(t, r.vars.slice(1)), null);
  });

  test("readTemplateMessage: template or body, not both; values only with a template", () => {
    assert.equal(readTemplateMessage({ contactId: "c", channel: "email", body: "x" }), null);
    assert.deepEqual(readTemplateMessage({ contactId: "c", channel: "email", template: { body: "x" } }), { template: { body: "x" }, values: {} });
    for (const m of [
      { channel: "email", body: "x", template: { body: "y" } },
      { channel: "email", body: "x", values: { a: "b" } },
      { channel: "email", template: "x" },
      { channel: "email", template: { body: "" } },
      { channel: "email", template: { body: "x", footer: "" } },
      { channel: "sms", template: { body: "x", subject: "s" } },
      { channel: "email", template: { body: "x" }, values: ["a"] },
    ]) assert.throws(() => readTemplateMessage(m), TemplateError, JSON.stringify(m));
  });

  test("templates need contract 0.4", () => {
    assert.match(templateVersionProblem("0.3", { template: { body: "x" } }) ?? "", /new in contract 0\.4/);
    assert.match(templateVersionProblem(undefined, { values: {} }) ?? "", /new in contract 0\.4/);
    assert.equal(templateVersionProblem("0.4", { template: { body: "x" } }), null);
    assert.equal(templateVersionProblem("0.3", { body: "x" }), null);
  });
});
