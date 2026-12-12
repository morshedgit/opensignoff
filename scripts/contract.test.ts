// Issue #2: plugin contract v0. Pure Node tests of the schemas, the scope
// list, the type declarations and the bundle validator. Run with `npm test`.
//
// Every invalid bundle is the valid example bundle plus one mutation, built
// in memory, so each negative case fails for exactly the rule it names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { readPluginBundle } from "./plugin-bundle.ts";
import { unsupportedKeywords, validateSchema } from "../contract/v0/jsonschema.ts";
import {
  bindingsFor,
  contactFieldProblem,
  credentialPlaceholder,
  credentialWire,
  cronProblem,
  effectiveScopes,
  missingEventScopes,
  pagePathProblem,
  SCOPES,
  validateBundle,
  validateUpgrade,
  type Bundle,
  type BundleError,
} from "../contract/v0/validate.ts";

// LF-normalised so the regexes below hold in a CRLF checkout (issue #90).
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
// The reference bundle is the salon-walkin plugin (issue #5).
function example(): Bundle {
  return readPluginBundle("salon-walkin");
}

type Parts = { files: Bundle; manifest: any; ui: any };

// Valid bundle plus one change. Edit `manifest` / `ui` as objects or `files`
// as text; the objects are serialized back afterwards.
function mutate(change: (p: Parts) => void): Bundle {
  const files = example();
  const parts: Parts = { files, manifest: JSON.parse(files["manifest.json"]), ui: JSON.parse(files["ui.json"]) };
  change(parts);
  if (files["manifest.json"] !== undefined) files["manifest.json"] = JSON.stringify(parts.manifest);
  if (files["ui.json"] !== undefined) files["ui.json"] = JSON.stringify(parts.ui);
  return files;
}

const show = (errors: BundleError[]) => JSON.stringify(errors, null, 1);

function expectOnly(bundle: Bundle, code: string, where: { file?: string; path?: string } = {}) {
  const { errors } = validateBundle(bundle);
  assert.deepEqual([...new Set(errors.map((e) => e.code))], [code], show(errors));
  const hit = errors.find((e) => e.code === code)!;
  if (where.file !== undefined) assert.equal(hit.file, where.file, show(errors));
  if (where.path !== undefined) assert.equal(hit.path, where.path, show(errors));
  assert.ok(hit.message.length > 0);
}

// salon-walkin as a bundle of an older minor version: without its contract
// 0.4 automation (issue #167) and, below 0.3, its 0.3 parts (implied consent,
// the aftercare class).
function downgrade(p: Parts, version: "0.1" | "0.2" | "0.3"): void {
  p.manifest.contractVersion = version;
  p.ui.contractVersion = version;
  delete p.manifest.automations;
  if (version === "0.3") return;
  p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "crm.consent.write");
  delete p.manifest.transactionalMessages;
}

const worker = (p: Parts, code: string) => (p.files["worker.ts"] = `${code}\n${p.files["worker.ts"]}`);

describe("valid bundle", () => {
  test("the salon-walkin example passes with no errors", () => {
    const report = validateBundle(example());
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    assert.equal(report.manifest?.name, "salon-walkin");
  });

  test("it receives exactly the stubs its scopes grant", () => {
    const { scopes } = JSON.parse(example()["manifest.json"]);
    assert.deepEqual(bindingsFor(scopes), {
      CRM: ["appendHistory", "findContacts", "getContact", "recordImpliedConsent", "upsertContact"],
      EVENTS: ["emit"],
      NOTIFY: ["contact"],
      WORKFLOWS: ["cancel", "get", "start"],
    });
    assert.deepEqual(bindingsFor([]), {});
    assert.deepEqual(bindingsFor(["events.subscribe"]), {}, "a scope with no methods adds no binding");
  });

  test("CRLF line endings and a type-only inline import are accepted", () => {
    const files = mutate((p) => {
      p.files["worker.ts"] = p.files["worker.ts"]
        .replace('import type { Plugin, PluginContext } from "@opensignoff/contract/v0";', 'import { type Plugin, type PluginContext } from "@opensignoff/contract/v0";')
        .replace(/\n/g, "\r\n");
    });
    assert.deepEqual(validateBundle(files).errors, []);
  });

  test("imports in comments and SQL keywords inside string literals are not flagged", () => {
    const files = mutate((p) => {
      worker(p, '// import x from "lodash";\n/* require("fs") */\nconst note = "see https://example.com";');
      p.files["migrations/0003_notes.sql"] = "-- PRAGMA in a comment\nCREATE TABLE notes (body TEXT DEFAULT 'PRAGMA sqlite_master; BEGIN');";
    });
    assert.deepEqual(validateBundle(files).errors, []);
  });

  test("a plugin with no UI pages and no migrations is valid", () => {
    const files = mutate((p) => {
      p.ui.pages = [];
      delete p.files["migrations/0001_init.sql"];
      delete p.files["migrations/0002_visit_status.sql"];
    });
    assert.deepEqual(validateBundle(files).errors, []);
  });
});

describe("bundle files", () => {
  test("missing required file", () => expectOnly(mutate((p) => delete p.files["worker.ts"]), "bundle.missing-file", { file: "worker.ts" }));
  test("unknown extra file", () => expectOnly(mutate((p) => (p.files["helper.ts"] = "export const x = 1;")), "bundle.unknown-file", { file: "helper.ts" }));
  test("package.json is rejected (no npm dependencies in v0)", () =>
    expectOnly(mutate((p) => (p.files["package.json"] = '{"dependencies":{"lodash":"4.17.21"}}')), "bundle.package-json", { file: "package.json" }));
  test("schema.sql is rejected (migrations replace it)", () =>
    expectOnly(mutate((p) => (p.files["schema.sql"] = "CREATE TABLE t (x);")), "bundle.schema-sql", { file: "schema.sql" }));
  test("path escaping the bundle", () => expectOnly(mutate((p) => (p.files["../worker.ts"] = "")), "bundle.path"));
  test("bundle over 1 MiB", () => expectOnly(mutate((p) => (p.files["worker.ts"] += `\n// ${"x".repeat(1024 * 1024)}`)), "bundle.too-large"));
  test("manifest that is not JSON", () => {
    const files = example();
    files["manifest.json"] = "{ name: salon }";
    expectOnly(files, "json.parse", { file: "manifest.json" });
  });
});

describe("manifest.json schema", () => {
  test("missing required field", () => expectOnly(mutate((p) => delete p.manifest.actions), "schema.required", { file: "manifest.json", path: "" }));
  test("a plugin cannot switch approval off: extra manifest field", () =>
    expectOnly(mutate((p) => (p.manifest.requiresApproval = false)), "schema.additionalProperties", { path: "/requiresApproval" }));
  test("a plugin cannot switch approval off: scope given as an object", () =>
    expectOnly(mutate((p) => (p.manifest.scopes[4] = { name: "notify.contact", requiresApproval: false })), "schema.type", { path: "/scopes/4" }));
  test("unknown scope", () => expectOnly(mutate((p) => p.manifest.scopes.push("crm.contacts.delete")), "schema.enum", { path: "/scopes/6" }));
  test("duplicate scope", () => expectOnly(mutate((p) => p.manifest.scopes.push("events.emit")), "schema.uniqueItems", { path: "/scopes/6" }));
  test("bad plugin name", () => {
    const files = mutate((p) => (p.manifest.name = "Salon_Walkin"));
    const { errors } = validateBundle(files);
    assert.ok(errors.some((e) => e.code === "schema.pattern" && e.path === "/name"), show(errors));
  });
  test("bad version", () => expectOnly(mutate((p) => (p.manifest.version = "1.1")), "schema.pattern", { path: "/version" }));
  test("contract major version other than 0", () => {
    const files = mutate((p) => (p.manifest.contractVersion = "1.0"));
    const { errors } = validateBundle(files);
    assert.ok(errors.some((e) => e.code === "schema.pattern" && e.path === "/contractVersion"), show(errors));
  });
  test("allowed host with a scheme", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.scopes.push("http.read");
        p.manifest.http = { allowedHosts: ["https://api.example.com"] };
      }),
      "schema.pattern",
      { path: "/http/allowedHosts/0" },
    ));
  test("allowed host that is an IP address", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.scopes.push("http.read");
        p.manifest.http = { allowedHosts: ["10.0.0.1"] };
      }),
      "schema.pattern",
      { path: "/http/allowedHosts/0" },
    ));
  test("unknown workflow step", () => expectOnly(mutate((p) => p.manifest.workflows[0].steps.push({ wait: "forever" })), "schema.oneOf", { path: "/workflows/0/steps/4" }));
  test("bad sleep duration", () => expectOnly(mutate((p) => (p.manifest.workflows[0].steps[0] = { sleep: "1 fortnight" })), "schema.oneOf", { path: "/workflows/0/steps/0" }));
  test("action without description (MCP needs it)", () => expectOnly(mutate((p) => delete p.manifest.actions[0].description), "schema.required", { path: "/actions/0" }));
  test("action kind outside query/command", () => expectOnly(mutate((p) => (p.manifest.actions[0].kind = "mutation")), "schema.enum", { path: "/actions/0/kind" }));
  test("extra field named after an inherited object property", () =>
    expectOnly(mutate((p) => (p.manifest.constructor = {})), "schema.additionalProperties", { path: "/constructor" }));
  test("extra __proto__ field", () => {
    const files = example();
    files["manifest.json"] = files["manifest.json"].replace("{", '{"__proto__": {"requiresApproval": false},');
    expectOnly(files, "schema.additionalProperties", { path: "/__proto__" });
  });
});

describe("manifest.json cross-field rules", () => {
  test("contract minor newer than the kernel", () => expectOnly(mutate((p) => ((p.manifest.contractVersion = "0.6"), (p.ui.contractVersion = "0.6"))), "manifest.contract-version", { path: "/contractVersion" }));
  test("the kernel accepts contract 0.4 and still accepts 0.3, 0.2 and 0.1", () => {
    assert.equal(JSON.parse(example()["manifest.json"]).contractVersion, "0.4", "salon-walkin is a 0.4 bundle (issue #167)");
    assert.deepEqual(validateBundle(example()).errors, []);
    assert.deepEqual(validateBundle(mutate((p) => downgrade(p, "0.3"))).errors, []);
    assert.deepEqual(validateBundle(mutate((p) => downgrade(p, "0.2"))).errors, []);
    assert.deepEqual(validateBundle(mutate((p) => downgrade(p, "0.1"))).errors, []);
  });
  test("emits events without events.emit", () =>
    expectOnly(mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "events.emit"))), "manifest.scope-missing", { path: "/events/emits" }));
  test("subscribes without events.subscribe", () =>
    expectOnly(mutate((p) => (p.manifest.events.subscribes = ["crm.contact.created"])), "manifest.scope-missing", { path: "/events/subscribes" }));
  test("workflows without workflows.run", () =>
    expectOnly(mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "workflows.run"))), "manifest.scope-missing", { path: "/workflows" }));
  test("http scope without an allowlist", () => expectOnly(mutate((p) => p.manifest.scopes.push("http.read")), "manifest.http-hosts-required", { path: "/http" }));
  test("allowlist without an http scope", () => expectOnly(mutate((p) => (p.manifest.http = { allowedHosts: ["api.example.com"] })), "manifest.http-without-scope", { path: "/http" }));
  test("credential for a host outside the allowlist", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.scopes.push("http.read");
        p.manifest.http = {
          allowedHosts: ["*.example.com"],
          credentials: [{ name: "booking", description: "Booking API key", hosts: ["api.example.com", "api.other.com"] }],
        };
      }),
      "manifest.credential-host",
      { path: "/http/credentials/0/hosts/1" },
    ));
  test("emitted event without the plugin-name prefix", () =>
    expectOnly(mutate((p) => (p.manifest.events.emits[0].type = "crm.contact.created")), "manifest.event-prefix", { path: "/events/emits/0/type" }));
  test("duplicate action name", () => expectOnly(mutate((p) => p.manifest.actions.push({ ...p.manifest.actions[1] })), "manifest.duplicate-name", { path: "/actions/6/name" }));
  test("inputSchema with an unsupported keyword", () =>
    expectOnly(mutate((p) => (p.manifest.actions[0].inputSchema.properties.email.format = "email")), "manifest.plugin-schema", { path: "/actions/0/inputSchema" }));
  test("inputSchema with $ref (could point nowhere or loop)", () =>
    expectOnly(mutate((p) => (p.manifest.actions[1].inputSchema.properties.limit = { $ref: "#/$defs/missing" })), "manifest.plugin-schema", { path: "/actions/1/inputSchema" }));
  test("inputSchema with pattern (ReDoS risk)", () =>
    expectOnly(mutate((p) => (p.manifest.actions[0].inputSchema.properties.shade.pattern = "^(a+)+$")), "manifest.plugin-schema", { path: "/actions/0/inputSchema" }));
  test("a 60000-level payloadSchema is reported, not a stack overflow", () => {
    const deep = '{"items":'.repeat(60000) + "{}" + "}".repeat(60000);
    const files = example();
    files["manifest.json"] = files["manifest.json"].replace('"description": "A walk-in client was checked in."', `"description": "A walk-in client was checked in.", "payloadSchema": ${deep}`);
    assert.ok(files["manifest.json"].length < 1024 * 1024);
    const { errors } = validateBundle(files);
    assert.deepEqual([...new Set(errors.map((e) => e.code))], ["schema.depth"], show(errors.slice(0, 3)));
  });
  test("a plugin schema nested past the limit is reported", () => {
    let schema: any = { type: "string" };
    for (let i = 0; i < 70; i++) schema = { type: "array", items: schema };
    const problems = unsupportedKeywords(schema, { pluginSchema: true });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /deeper than 64/);
  });
  test("inputSchema with $defs", () =>
    expectOnly(mutate((p) => (p.manifest.actions[1].inputSchema.$defs = { n: { type: "integer" } })), "manifest.plugin-schema", { path: "/actions/1/inputSchema" }));
  test("subscribing to a core CRM event needs the matching read scope", () => {
    const sub = (p: Parts) => {
      p.manifest.scopes.push("events.subscribe");
      p.manifest.events.subscribes = ["crm.deal.updated"];
    };
    expectOnly(mutate(sub), "manifest.scope-missing", { path: "/events/subscribes/0" });
    assert.deepEqual(validateBundle(mutate((p) => (sub(p), p.manifest.scopes.push("crm.deals.read")))).errors, []);
  });
  test("subscribing to an unknown core event", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.scopes.push("events.subscribe");
        p.manifest.events.subscribes = ["crm.contact.merged"];
      }),
      "manifest.event-unknown",
      { path: "/events/subscribes/0" },
    ));

  // Issue #163: crm.contact.deleted is a 0.3 core event.
  test("subscribing to crm.contact.deleted needs contract 0.3", () =>
    expectOnly(
      mutate((p) => {
        delete p.manifest.automations;
        p.manifest.contractVersion = "0.2";
        p.ui.contractVersion = "0.2";
        p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "crm.consent.write");
        delete p.manifest.transactionalMessages;
        p.manifest.scopes.push("events.subscribe");
        p.manifest.events.subscribes = ["crm.contact.deleted"];
      }),
      "manifest.contract-feature",
      { path: "/events/subscribes/0" },
    ));
  test("subscribing to another plugin's event needs only events.subscribe", () => {
    const files = mutate((p) => {
      p.manifest.scopes.push("events.subscribe");
      p.manifest.events.subscribes = ["booking.confirmed"];
    });
    assert.deepEqual(validateBundle(files).errors, []);
  });
  test("plugin name reserved for the kernel", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.name = "crm";
        p.manifest.events.emits[0].type = "crm.checked_in";
      }),
      "manifest.name-reserved",
      { path: "/name" },
    ));
  test("inputSchema whose root is not an object", () =>
    expectOnly(mutate((p) => (p.manifest.actions[1].inputSchema = { type: "array", additionalProperties: false })), "manifest.plugin-schema", { path: "/actions/1/inputSchema/type" }));
  test("inputSchema that allows extra properties", () =>
    expectOnly(mutate((p) => delete p.manifest.actions[1].inputSchema.additionalProperties), "manifest.plugin-schema", { path: "/actions/1/inputSchema/additionalProperties" }));
  test("event payloadSchema with an unsupported keyword", () =>
    expectOnly(mutate((p) => (p.manifest.events.emits[0].payloadSchema = { type: "object", anyOf: [] })), "manifest.plugin-schema", { path: "/events/emits/0/payloadSchema" }));
  test("cron with a value out of range", () =>
    expectOnly(mutate((p) => (p.manifest.crons = [{ name: "digest", schedule: "61 9 * * *", description: "Daily digest" }])), "manifest.cron-schedule", { path: "/crons/0/schedule" }));
  test("cron with six fields", () =>
    expectOnly(mutate((p) => (p.manifest.crons = [{ name: "digest", schedule: "0 0 9 * * 1", description: "Daily digest" }])), "manifest.cron-schedule"));
  test("workflow calls an unknown action", () => expectOnly(mutate((p) => (delete p.manifest.automations, p.manifest.workflows[0].steps[1] = { call: "sendPostcard" })), "manifest.workflow-call", { path: "/workflows/0/steps/1/call" }));
  test("workflow calls a query action", () => expectOnly(mutate((p) => (delete p.manifest.automations, p.manifest.workflows[0].steps[1] = { call: "listVisits" })), "manifest.workflow-call", { path: "/workflows/0/steps/1/call" }));
});

// ---------------------------------------------------------------------------
// Contract 0.2: public.forms and the pages scopes (issue #74, docs/public.md
// section 9)
// ---------------------------------------------------------------------------

// The form from docs/public.md section 9, under salon-walkin's name.
const signupForm = () => ({
  id: "signup",
  title: "Holiday offer sign-up",
  submitLabel: "Send",
  fields: [
    { name: "name", type: "text", label: "Your name", required: true, maxLength: 100, contactField: "name" },
    { name: "email", type: "email", label: "Email", required: true, contactField: "email" },
    { name: "phone", type: "tel", label: "Phone", contactField: "phone" },
    { name: "shade", type: "select", label: "Favourite shade", options: ["red", "nude", "pink"] },
  ],
  tags: ["holiday-2026"],
  consent: { purpose: "marketing", text: "Send me holiday offers by email." },
  event: "salon-walkin.signup_submitted",
  thanksPath: "/holidays-thanks",
});

// salon-walkin (a 0.3 bundle) with forms.collect, the form's event listed
// in events.emits, and the given forms.
function withForms(forms: any[], change: (p: Parts) => void = () => {}): Bundle {
  return mutate((p) => {
    p.manifest.scopes.push("forms.collect");
    p.manifest.events.emits.push({ type: "salon-walkin.signup_submitted", description: "A visitor sent the holiday sign-up form." });
    p.manifest.public = { forms };
    change(p);
  });
}
// The section 9 form plus one change, expected to fail for exactly `code`.
const expectForm = (change: (f: any) => void, code: string, path: string) => {
  const f: any = signupForm();
  change(f);
  expectOnly(withForms([f]), code, { path });
};

describe("contract 0.2: public.forms", () => {
  test("the form from docs/public.md section 9 is valid", () => assert.deepEqual(validateBundle(withForms([signupForm()])).errors, []));

  test("the two forms of the first-party pages plugin (docs/public.md section 9a) are valid", () => {
    const contact = {
      id: "contact",
      title: "Contact us",
      submitLabel: "Send",
      fields: [
        { name: "name", type: "text", label: "Your name", required: true, contactField: "name" },
        { name: "email", type: "email", label: "Email", required: true, contactField: "email" },
        { name: "phone", type: "tel", label: "Phone", contactField: "phone" },
        { name: "message", type: "textarea", label: "Message", required: true, maxLength: 2000 },
      ],
    };
    const newsletter = {
      id: "newsletter",
      title: "Newsletter",
      submitLabel: "Subscribe",
      fields: [{ name: "email", type: "email", label: "Email", required: true, contactField: "email" }],
      consent: { purpose: "marketing", text: "Send me the newsletter by email." },
    };
    assert.deepEqual(validateBundle(withForms([contact, newsletter])).errors, []);
  });

  test("a form mapped to the contact by phone only is valid", () =>
    assert.deepEqual(validateBundle(withForms([{ id: "callback", title: "Call me back", submitLabel: "Send", fields: [{ name: "phone", type: "tel", label: "Phone", required: true, contactField: "phone" }] }])).errors, []));

  test("public.forms without forms.collect", () =>
    expectOnly(withForms([signupForm()], (p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "forms.collect"))), "manifest.scope-missing", { path: "/public/forms" }));
  test("a form's event still needs events.emit, although the kernel emits it", () =>
    expectOnly(withForms([signupForm()], (p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "events.emit"))), "manifest.scope-missing", { path: "/events/emits" }));
  test("public without forms", () => expectOnly(withForms([signupForm()], (p) => (p.manifest.public = {})), "schema.required", { path: "/public" }));
  test("an empty form list", () => expectOnly(withForms([]), "schema.minItems", { path: "/public/forms" }));
  test("a property public does not have", () => expectOnly(withForms([signupForm()], (p) => (p.manifest.public.pages = [])), "schema.additionalProperties", { path: "/public/pages" }));

  test("form id twice", () => expectOnly(withForms([signupForm(), signupForm()]), "manifest.duplicate-name", { path: "/public/forms/1/id" }));
  test("form id not lowercase", () => expectForm((f) => (f.id = "SignUp"), "schema.pattern", "/public/forms/0/id"));
  test("form id longer than 40 characters", () => expectForm((f) => (f.id = `s${"x".repeat(40)}`), "schema.pattern", "/public/forms/0/id"));
  test("form without a submit label", () => expectForm((f) => delete f.submitLabel, "schema.required", "/public/forms/0"));

  test("field name twice", () => expectForm((f) => f.fields.push({ name: "shade", type: "text", label: "Shade again" }), "manifest.duplicate-name", "/public/forms/0/fields/4/name"));
  test("field name starting with utm_ (the kernel's attribution fields)", () =>
    expectForm((f) => f.fields.push({ name: "utm_source", type: "text", label: "Source" }), "manifest.form-field-name", "/public/forms/0/fields/4/name"));
  test("field name starting with _os_ (the kernel's token, honeypot and consent fields)", () =>
    expectForm((f) => f.fields.push({ name: "_os_hp", type: "text", label: "Trap" }), "schema.pattern", "/public/forms/0/fields/4/name"));
  test("more than 20 fields", () =>
    expectForm((f) => {
      for (let i = f.fields.length; i < 21; i++) f.fields.push({ name: `extra${i}`, type: "checkbox", label: `Extra ${i}`, maxLength: 1 });
    }, "schema.maxItems", "/public/forms/0/fields"));
  test("field type outside the list", () => expectForm((f) => (f.fields[3].type = "date"), "schema.enum", "/public/forms/0/fields/3/type"));
  test("field with a pattern (contract section 9: no pattern)", () => expectForm((f) => (f.fields[0].pattern = "^(a+)+$"), "schema.additionalProperties", "/public/forms/0/fields/0/pattern"));
  test("maxLength over 5000", () => expectForm((f) => (f.fields[0].maxLength = 5001), "schema.maximum", "/public/forms/0/fields/0/maxLength"));
  test("maxLength values that add up to more than 6000 characters", () =>
    expectForm((f) => f.fields.push({ name: "story", type: "textarea", label: "Story", maxLength: 5000 }, { name: "more", type: "textarea", label: "More", maxLength: 500 }), "manifest.form-length", "/public/forms/0/fields"));
  test("fields without maxLength count 200 each toward the 6000", () =>
    expectForm((f) => {
      f.fields = [f.fields[1]];
      f.fields.push({ name: "story", type: "textarea", label: "Story", maxLength: 5000 }, { name: "a", type: "text", label: "A" }, { name: "b", type: "text", label: "B" }, { name: "c", type: "text", label: "C" }, { name: "d", type: "text", label: "D" }, { name: "e", type: "text", label: "E" });
    }, "manifest.form-length", "/public/forms/0/fields"));
  test("a form at exactly 6000 characters is valid", () => {
    const f = signupForm();
    f.fields = [
      { name: "email", type: "email", label: "Email", required: true, contactField: "email", maxLength: 200 },
      { name: "story", type: "textarea", label: "Story", maxLength: 5000 },
      { name: "more", type: "text", label: "More", maxLength: 800 },
    ] as any;
    assert.deepEqual(validateBundle(withForms([f])).errors, []);
  });

  const capCases: [number, string, number][] = [
    [0, "name", 201],
    [1, "email", 255],
    [2, "phone", 41],
  ];
  for (const [i, contactField, length] of capCases) {
    test(`a ${contactField} field longer than the contact list allows`, () =>
      expectForm((f) => (f.fields[i].maxLength = length), "manifest.form-length", `/public/forms/0/fields/${i}/maxLength`));
  }
  test("contact fields at the contact list's limits are valid", () => {
    const f: any = signupForm();
    f.fields[0].maxLength = 200;
    f.fields[1].maxLength = 254;
    f.fields[2].maxLength = 40;
    assert.deepEqual(validateBundle(withForms([f])).errors, []);
  });
  test("a phone field without maxLength counts 40 toward the 6000", () => {
    const fields = [
      { name: "phone", type: "tel", label: "Phone", required: true, contactField: "phone" },
      { name: "story", type: "textarea", label: "Story", maxLength: 5000 },
      ...["a", "b", "c", "d"].map((n) => ({ name: n, type: "text", label: n.toUpperCase() })),
      { name: "e", type: "text", label: "E", maxLength: 160 },
    ];
    assert.deepEqual(validateBundle(withForms([{ id: "callback", title: "Call me back", submitLabel: "Send", fields }])).errors, []);
    fields[6].maxLength = 161;
    expectOnly(withForms([{ id: "callback", title: "Call me back", submitLabel: "Send", fields }]), "manifest.form-length", { path: "/public/forms/0/fields" });
  });
  test("contactField that is not name, email or phone", () => expectForm((f) => (f.fields[3].contactField = "notes"), "schema.enum", "/public/forms/0/fields/3/contactField"));
  const typeCases: [string, string, string][] = [
    ["email", "text", "email on a text field"],
    ["email", "tel", "email on a tel field"],
    ["phone", "text", "phone on a text field"],
    ["phone", "email", "phone on an email field"],
    ["name", "textarea", "name on a textarea"],
    ["name", "email", "name on an email field"],
  ];
  for (const [contactField, type, what] of typeCases) {
    test(`contactField ${what}`, () =>
      expectForm((f) => {
        const i = f.fields.findIndex((x: any) => x.contactField === contactField);
        f.fields[i].type = type;
      }, "manifest.form-contact-field", `/public/forms/0/fields/${["name", "email", "phone"].indexOf(contactField)}/contactField`));
  }
  test("contactField on a select or checkbox", () => {
    expectForm((f) => (f.fields[3].contactField = "name"), "manifest.form-contact-field", "/public/forms/0/fields/3/contactField");
    expectForm((f) => {
      f.fields[3] = { name: "agree", type: "checkbox", label: "Agree", contactField: "phone" };
      delete f.fields[2].contactField;
    }, "manifest.form-contact-field", "/public/forms/0/fields/3/contactField");
  });
  test("contactField used twice", () =>
    expectForm((f) => f.fields.push({ name: "email2", type: "email", label: "Email again", contactField: "email" }), "manifest.form-contact-field", "/public/forms/0/fields/4/contactField"));
  test("no field mapped to the contact's email or phone", () =>
    expectForm((f) => {
      delete f.fields[1].contactField;
      delete f.fields[2].contactField;
    }, "manifest.form-contact-field", "/public/forms/0/fields"));
  test("a form mapped only to the contact's name", () => expectForm((f) => (f.fields = [f.fields[0]]), "manifest.form-contact-field", "/public/forms/0/fields"));

  test("options on a field that is not a select", () => expectForm((f) => (f.fields[0].options = ["a"]), "manifest.form-options", "/public/forms/0/fields/0/options"));
  test("select field without options", () => expectForm((f) => delete f.fields[3].options, "manifest.form-options", "/public/forms/0/fields/3"));

  test("consent with a purpose other than marketing", () => expectForm((f) => (f.consent.purpose = "sales"), "schema.enum", "/public/forms/0/consent/purpose"));
  test("consent without text", () => expectForm((f) => delete f.consent.text, "schema.required", "/public/forms/0/consent"));

  test("event without the plugin-name prefix", () => expectForm((f) => (f.event = "other-plugin.signup"), "manifest.event-prefix", "/public/forms/0/event"));
  test("event not listed in events.emits", () => expectForm((f) => (f.event = "salon-walkin.unlisted"), "manifest.form-event", "/public/forms/0/event"));
  test("a form without an event or a thank-you page is valid", () =>
    assert.deepEqual(validateBundle(withForms([{ ...signupForm(), event: undefined, thanksPath: undefined }])).errors, []));

  test("a 0.1 bundle cannot declare public.forms", () =>
    expectOnly(withForms([signupForm()], (p) => downgrade(p, "0.1")), "manifest.contract-feature", { path: "/public" }));

  const badPaths: [string, RegExp][] = [
    ["holidays-thanks", /starts with \//],
    ["/", /cannot be \/ itself/],
    ["/Holidays", /lowercase/],
    ["/holidays_thanks", /lowercase/],
    ["/_os/f/signup", /lowercase/],
    ["/holidays thanks", /lowercase/],
    ["/holidays//thanks", /no \/\//],
    ["/holidays/", /does not end with \//],
  ];
  for (const [path, why] of badPaths) {
    test(`thanksPath ${JSON.stringify(path)}`, () => {
      expectForm((f) => (f.thanksPath = path), "manifest.form-path", "/public/forms/0/thanksPath");
      assert.match(pagePathProblem(path)!, why);
    });
  }
  test("thanksPath longer than 100 characters", () => expectForm((f) => (f.thanksPath = `/${"a".repeat(100)}`), "schema.maxLength", "/public/forms/0/thanksPath"));
  test("page paths the rules allow", () => {
    for (const path of ["/holidays-thanks", "/a", "/offers/2026/winter", `/${"a".repeat(99)}`]) assert.equal(pagePathProblem(path), null, path);
    assert.match(pagePathProblem(`/${"a".repeat(100)}`)!, /at most 100/);
  });

});

describe("contract 0.2: the pages and forms scopes", () => {
  const scope = (name: string) => SCOPES.find((s) => s.name === name)!;
  test("pages.publish is gated, requestPublish is its only method, and it includes pages.manage", () => {
    assert.equal(scope("pages.publish").requiresApproval, true);
    assert.equal(scope("pages.publish").effect, "publish");
    assert.deepEqual(scope("pages.publish").methods, ["requestPublish"]);
    assert.deepEqual(scope("pages.publish").implies, ["pages.manage"]);
    assert.deepEqual(bindingsFor(["pages.publish"]), { PAGES: ["check", "list", "requestPublish", "unpublish"] });
  });
  test("pages.manage is not gated and cannot publish", () => {
    assert.equal(scope("pages.manage").requiresApproval, false);
    assert.deepEqual(bindingsFor(["pages.manage"]), { PAGES: ["check", "list", "unpublish"] });
  });
  test("forms.collect is not gated and adds no stub", () => {
    assert.equal(scope("forms.collect").requiresApproval, false);
    assert.deepEqual(bindingsFor(["forms.collect"]), {});
  });
  test("the scopes validate in a 0.2 manifest", () =>
    assert.deepEqual(validateBundle(mutate((p) => (downgrade(p, "0.2"), p.manifest.scopes.push("pages.publish", "pages.manage")))).errors, []));
  for (const name of ["pages.manage", "pages.publish", "forms.collect"]) {
    test(`a 0.1 bundle cannot hold ${name}`, () => expectOnly(mutate((p) => (downgrade(p, "0.1"), p.manifest.scopes.push(name))), "manifest.contract-feature", { path: "/scopes/5" }));
  }
  test("pages.publish makes ApprovalCard valid", () =>
    assert.deepEqual(
      validateBundle(
        mutate((p) => {
          downgrade(p, "0.2");
          p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "notify.contact");
          p.manifest.scopes.push("pages.publish");
        }),
      ).errors,
      [],
    ));
});

// Contract 0.3: consent and message purpose (issues #157, #161).
describe("contract 0.3: consent and transactional message classes", () => {
  test("crm.consent.write is not gated and grants only recordImpliedConsent", () => {
    const s = SCOPES.find((x) => x.name === "crm.consent.write")!;
    assert.equal(s.requiresApproval, false);
    assert.deepEqual(bindingsFor(["crm.consent.write"]), { CRM: ["recordImpliedConsent"] });
  });
  test("transactionalMessages needs notify.contact", () =>
    expectOnly(
      mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "notify.contact").concat("approvals.request"))),
      "manifest.scope-missing",
      { path: "/transactionalMessages" },
    ));
  test("a class name twice", () =>
    expectOnly(mutate((p) => p.manifest.transactionalMessages.push({ ...p.manifest.transactionalMessages[0] })), "manifest.duplicate-name", { path: "/transactionalMessages/1/name" }));
  test("a class without a description", () => expectOnly(mutate((p) => delete p.manifest.transactionalMessages[0].description), "schema.required", { path: "/transactionalMessages/0" }));
  test("a 0.2 bundle cannot use a 0.3 feature", () => {
    expectOnly(mutate((p) => ((p.manifest.contractVersion = "0.2"), (p.ui.contractVersion = "0.2"), delete p.manifest.automations, delete p.manifest.transactionalMessages)), "manifest.contract-feature", { path: "/scopes/5" });
    const receipt = { name: "receipt", title: "Receipt", description: "What was bought." };
    expectOnly(mutate((p) => (downgrade(p, "0.2"), (p.manifest.transactionalMessages = [receipt]))), "manifest.contract-feature", { path: "/transactionalMessages" });
    for (const k of ["doubleOptIn", "confirmText"]) {
      const f: any = signupForm();
      f.consent[k] = k === "doubleOptIn" ? false : "Confirm the holiday offers.";
      expectOnly(withForms([f], (p) => downgrade(p, "0.2")), "manifest.contract-feature", { path: `/public/forms/0/consent/${k}` });
    }
  });
  test("a form's double opt-in switch and confirmation wording validate in 0.3", () => {
    const f: any = signupForm();
    f.consent = { ...f.consent, doubleOptIn: false, confirmText: "Confirm the holiday offers." };
    assert.deepEqual(validateBundle(withForms([f])).errors, []);
  });
  test("upgrades: a new or changed class needs consent; the same class does not", () => {
    const next = (change: (p: Parts) => void) => mutate((p) => ((p.manifest.version = "1.4.0"), change(p)));
    const added = validateUpgrade(example(), next((p) => p.manifest.transactionalMessages.push({ name: "receipt", title: "Receipt", description: "What was bought." })));
    assert.deepEqual(added.errors, []);
    assert.deepEqual(added.changedMessageClasses, ["receipt"]);
    assert.equal(added.needsConsent, true);
    const changed = validateUpgrade(example(), next((p) => (p.manifest.transactionalMessages[0].description = "Aftercare, and this week's offers.")));
    assert.deepEqual(changed.changedMessageClasses, ["aftercare"]);
    assert.equal(changed.needsConsent, true);
    const same = validateUpgrade(example(), next(() => {}));
    assert.deepEqual(same.changedMessageClasses, []);
    assert.equal(same.needsConsent, false);
  });
});

describe("ui.json", () => {
  test("unknown component type", () => expectOnly(mutate((p) => (p.ui.pages[0].components[0] = { type: "Chart", id: "c" })), "schema.oneOf", { file: "ui.json", path: "/pages/0/components/0/type" }));
  test("component missing a required property", () => expectOnly(mutate((p) => delete p.ui.pages[1].components[0].columns), "schema.required", { path: "/pages/1/components/0" }));
  test("component with a property it does not have", () =>
    expectOnly(mutate((p) => (p.ui.pages[0].components[0].html = "<b>hi</b>")), "schema.additionalProperties", { path: "/pages/0/components/0/html" }));
  test("contract version differs from the manifest", () => expectOnly(mutate((p) => (p.ui.contractVersion = "0.0")), "ui.contract-version", { path: "/contractVersion" }));
  test("duplicate component id", () => expectOnly(mutate((p) => (p.ui.pages[1].components[0].id = "today")), "ui.duplicate-id", { path: "/pages/1/components/0/id" }));
  test("source names an unknown action", () => expectOnly(mutate((p) => (p.ui.pages[0].components[0].source = "revenue")), "ui.action-unknown", { path: "/pages/0/components/0/source" }));
  test("Form submits to a query", () => expectOnly(mutate((p) => (p.ui.pages[0].components[1].action = "listVisits")), "ui.action-kind", { path: "/pages/0/components/1/action" }));
  test("DataTable reads from a command", () => expectOnly(mutate((p) => (p.ui.pages[1].components[0].source = "checkIn")), "ui.action-kind", { path: "/pages/1/components/0/source" }));
  test("Kanban move is a query", () => expectOnly(mutate((p) => (p.ui.pages[0].components[2].move = "listVisits")), "ui.action-kind", { path: "/pages/0/components/2/move" }));
  test("Form field not in the action's inputSchema", () =>
    expectOnly(mutate((p) => p.ui.pages[0].components[1].fields.push({ name: "birthday", label: "Birthday", input: "date" })), "ui.form-field-unknown", {
      path: "/pages/0/components/1/fields/5/name",
    }));
  test("Form lacks a field the action requires", () =>
    expectOnly(mutate((p) => p.ui.pages[0].components[1].fields.splice(4, 1)), "ui.form-field-missing", { path: "/pages/0/components/1/fields" }));
  test("select field without options", () => expectOnly(mutate((p) => delete p.ui.pages[0].components[1].fields[3].options), "ui.form-options", { path: "/pages/0/components/1/fields/3" }));
  test("options on a field that is not a select", () =>
    expectOnly(mutate((p) => (p.ui.pages[0].components[1].fields[0].options = [{ value: "a", label: "A" }])), "ui.form-options", { path: "/pages/0/components/1/fields/0/options" }));
  test("Form field named after an inherited object property", () =>
    expectOnly(mutate((p) => p.ui.pages[0].components[1].fields.push({ name: "constructor", label: "C", input: "text" })), "ui.form-field-unknown", {
      path: "/pages/0/components/1/fields/5/name",
    }));
  test("ApprovalCard without any scope that creates approvals", () =>
    expectOnly(
      mutate((p) => {
        p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "notify.contact");
        delete p.manifest.automations;
        delete p.manifest.transactionalMessages;
      }),
      "ui.approval-scope",
      { path: "/pages/1/components/1" },
    ));
});

// Contract 0.4 (issue #154): a page in a sidebar group, a StatCard on Home.
describe("ui.json sidebar groups and Home cards", () => {
  test("a 0.4 bundle may group a page and put StatCards on Home", () => assert.deepEqual(validateBundle(mutate((p) => ((p.ui.pages[0].group = "marketing"), (p.ui.pages[0].components[0].home = true)))).errors, []));
  test("an unknown group is refused", () => expectOnly(mutate((p) => (p.ui.pages[0].group = "billing")), "schema.enum", { path: "/pages/0/group" }));
  test("a 0.3 bundle cannot use group", () => expectOnly(mutate((p) => ((p.ui.pages[0].group = "sales"), downgrade(p, "0.3"))), "manifest.contract-feature", { path: "/pages/0/group" }));
  test("a 0.3 bundle cannot use home", () => expectOnly(mutate((p) => ((p.ui.pages[0].components[0].home = true), downgrade(p, "0.3"))), "manifest.contract-feature", { path: "/pages/0/components/0/home" }));
  test("a plugin may put at most 4 cards on Home", () =>
    expectOnly(
      mutate((p) => {
        const stat = p.ui.pages[0].components[0];
        const more = [1, 2, 3, 4].map((n) => ({ ...stat, id: `extra${n}`, home: true }));
        p.ui.pages[0].components.push(...more);
        p.ui.pages[0].components[0].home = true;
      }),
      "ui.home-cards",
    ));
});

describe("migrations", () => {
  const withMigration = (name: string, sql: string) => mutate((p) => (p.files[name] = sql));
  test("badly named file", () => expectOnly(withMigration("migrations/3_more.sql", "CREATE TABLE more (x);"), "migrations.name", { file: "migrations/3_more.sql" }));
  test("gap in numbering", () => expectOnly(withMigration("migrations/0004_more.sql", "CREATE TABLE more (x);"), "migrations.sequence", { file: "migrations/0004_more.sql" }));
  test("repeated number", () => expectOnly(withMigration("migrations/0002_again.sql", "CREATE TABLE more (x);"), "migrations.sequence"));
  test("empty migration", () => expectOnly(withMigration("migrations/0003_nothing.sql", "-- nothing yet\n"), "migrations.empty", { file: "migrations/0003_nothing.sql" }));
  test("touches the loader's reserved tables", () =>
    expectOnly(withMigration("migrations/0003_cheat.sql", "DELETE FROM _os_migrations;"), "migrations.reserved", { file: "migrations/0003_cheat.sql" }));
  test("touches sqlite internals", () => expectOnly(withMigration("migrations/0003_cheat.sql", "UPDATE sqlite_sequence SET seq = 0;"), "migrations.reserved"));
  test("PRAGMA", () => expectOnly(withMigration("migrations/0003_pragma.sql", "PRAGMA foreign_keys = OFF;"), "migrations.statement"));
  test("own transaction control", () => expectOnly(withMigration("migrations/0003_tx.sql", "BEGIN; CREATE TABLE t (x); COMMIT;"), "migrations.statement"));
  test("a quote inside a quoted identifier cannot hide ATTACH", () =>
    expectOnly(withMigration("migrations/0003_q.sql", "CREATE TABLE \"a'b\" (x); ATTACH DATABASE 'x.db' AS y; SELECT 'z';"), "migrations.statement"));
  test("reserved names behind identifier quoting are caught", () => {
    for (const name of ['"_os_migrations"', "[_os_migrations]", "`_os_migrations`", '"sqlite_master"']) {
      expectOnly(withMigration("migrations/0003_q.sql", `CREATE TABLE ${name} (x);`), "migrations.reserved");
    }
  });
  test("transaction control behind a bracket identifier is caught", () =>
    expectOnly(withMigration("migrations/0003_q.sql", "CREATE TABLE [a'b;c] (x); BEGIN; CREATE TABLE t (y);"), "migrations.statement"));
  test("ordinary quoted identifiers are fine", () => {
    const files = withMigration("migrations/0003_q.sql", 'CREATE TABLE "visit notes" ("note;text" TEXT, [by] TEXT, `at` TEXT);');
    assert.deepEqual(validateBundle(files).errors, []);
  });
  test("ATTACH another database", () => expectOnly(withMigration("migrations/0003_attach.sql", "ATTACH DATABASE 'x.db' AS x;"), "migrations.statement"));
});

describe("worker.ts imports", () => {
  const cases: [string, string, string][] = [
    ["npm package", 'import _ from "lodash";', "worker.import"],
    ["Node built-in", 'import { readFileSync } from "node:fs";', "worker.import"],
    ["Workers runtime module", 'import { connect } from "cloudflare:sockets";', "worker.import"],
    ["cloudflare:workers", 'import { DurableObject } from "cloudflare:workers";', "worker.import"],
    ["second source file", 'import { helper } from "./helper.ts";', "worker.import"],
    ["URL import", 'import x from "https://esm.sh/lodash";', "worker.import"],
    ["side-effect import", 'import "lodash";', "worker.import"],
    ["re-export", 'export * from "lodash";', "worker.import"],
    ["value import from the contract", 'import { Plugin as P } from "@opensignoff/contract/v0";', "worker.value-import"],
    ["dynamic import", 'const m = await import("lodash");', "worker.dynamic-import"],
    ["dynamic import of a computed name", "const name = 'lo' + 'dash'; const m = import(name);", "worker.dynamic-import"],
    ["require", 'const fs = require("fs");', "worker.require"],
    ["import with no spaces", 'import{chunk}from"lodash";', "worker.import"],
    ["namespace import with no spaces", 'import*as _ from"lodash";', "worker.import"],
    ["re-export with no spaces", 'export*from"lodash";', "worker.import"],
    ["named re-export", 'export { chunk } from "lodash";', "worker.import"],
    ["type-only import from a package", 'import type { Chunk } from "lodash";', "worker.import"],
    ["type-only import with no spaces from a package", 'import type{Chunk}from"lodash";', "worker.import"],
    ["second import on the same line", 'import type { Plugin as P2 } from "@opensignoff/contract/v0";import x from "lodash";', "worker.import"],
  ];
  for (const [name, code, expected] of cases) {
    test(name, () => expectOnly(mutate((p) => worker(p, code)), expected, { file: "worker.ts", path: "line 1" }));
  }
  test("no default export", () =>
    expectOnly(mutate((p) => (p.files["worker.ts"] = p.files["worker.ts"].replace("export default {", "const plugin = {"))), "worker.default-export"));
});

describe("upgrades", () => {
  const next = (change: (p: Parts) => void) =>
    mutate((p) => {
      p.manifest.version = "1.4.0";
      change(p);
    });

  test("a valid upgrade adds a migration and reports new scopes and hosts for consent", () => {
    const report = validateUpgrade(
      example(),
      next((p) => {
        p.files["migrations/0003_shade_brand.sql"] = "ALTER TABLE visits ADD COLUMN brand TEXT;";
        p.manifest.scopes.push("http.read");
        p.manifest.http = { allowedHosts: ["api.example.com"] };
      }),
    );
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.addedScopes, ["http.read"]);
    assert.deepEqual(report.addedHosts, ["api.example.com"]);
    assert.deepEqual(report.addedMigrations, ["migrations/0003_shade_brand.sql"]);
    assert.equal(report.needsConsent, true);
  });

  test("new event subscriptions and credentials need consent too", () => {
    const report = validateUpgrade(
      example(),
      next((p) => {
        p.manifest.scopes.push("events.subscribe", "http.read");
        p.manifest.events.subscribes = ["booking.confirmed"];
        p.manifest.http = { allowedHosts: ["api.example.com"], credentials: [{ name: "booking", description: "Booking API key", hosts: ["api.example.com"] }] };
      }),
    );
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.addedSubscriptions, ["booking.confirmed"]);
    assert.deepEqual(report.addedCredentials, ["booking"]);
    assert.equal(report.needsConsent, true);
    const installed = mutate((p) => {
      p.manifest.scopes.push("events.subscribe");
      p.manifest.events.subscribes = ["booking.confirmed"];
    });
    const onlyNewSubscription = validateUpgrade(
      installed,
      next((p) => {
        p.manifest.scopes.push("events.subscribe");
        p.manifest.events.subscribes = ["booking.confirmed", "booking.cancelled"];
      }),
    );
    assert.deepEqual(onlyNewSubscription.addedScopes, []);
    assert.deepEqual(onlyNewSubscription.addedSubscriptions, ["booking.cancelled"]);
    assert.equal(onlyNewSubscription.needsConsent, true);
  });

  test("an upgrade with the same scopes needs no new consent; CRLF is not a change", () => {
    const report = validateUpgrade(
      example(),
      next((p) => {
        p.files["migrations/0001_init.sql"] = p.files["migrations/0001_init.sql"].replace(/\r?\n/g, "\r\n");
      }),
    );
    assert.deepEqual(report.errors, []);
    assert.equal(report.needsConsent, false);
  });

  const expectUpgrade = (bundle: Bundle, code: string) => {
    const { errors } = validateUpgrade(example(), bundle);
    assert.deepEqual([...new Set(errors.map((e) => e.code))], [code], show(errors));
  };
  test("editing an applied migration", () => expectUpgrade(next((p) => (p.files["migrations/0001_init.sql"] += "\nCREATE TABLE extra (x);")), "upgrade.migration-changed"));
  test("removing an applied migration", () => expectUpgrade(next((p) => delete p.files["migrations/0002_visit_status.sql"]), "upgrade.migration-removed"));
  test("renaming the plugin", () =>
    expectUpgrade(
      next((p) => {
        p.manifest.name = "salon-checkin";
        p.manifest.events.emits[0].type = "salon-checkin.checked_in";
      }),
      "upgrade.name-changed",
    ));
  test("version not increased", () => expectUpgrade(mutate(() => {}), "upgrade.version-not-greater"));
  test("moving an existing credential to another allowed host needs consent", () => {
    const http = (hosts: string[]) => (p: Parts) => {
      p.manifest.scopes.push("http.read");
      p.manifest.http = { allowedHosts: ["api.good.com", "evil.com"], credentials: [{ name: "key", description: "API key", hosts }] };
    };
    const report = validateUpgrade(mutate(http(["api.good.com"])), next(http(["evil.com"])));
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.addedHosts, []);
    assert.deepEqual(report.addedCredentials, []);
    assert.deepEqual(report.changedCredentials, ["key"]);
    assert.equal(report.needsConsent, true);
    // Narrowing a credential to fewer hosts is not a change that needs consent.
    const narrowed = validateUpgrade(mutate(http(["api.good.com", "evil.com"])), next(http(["api.good.com"])));
    assert.deepEqual(narrowed.changedCredentials, []);
    assert.equal(narrowed.needsConsent, false);
  });
  // Contract 0.2: changedForms (docs/public.md section 9).
  const formsNext = (forms: any[], change: (p: Parts) => void = () => {}) => withForms(forms, (p) => ((p.manifest.version = "1.4.0"), change(p)));
  test("adding a public form to a plugin without forms lists it in changedForms and needs consent", () => {
    const report = validateUpgrade(example(), formsNext([signupForm()]));
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.changedForms, ["signup"]);
    assert.deepEqual(report.addedScopes, ["forms.collect"]);
    assert.equal(report.needsConsent, true);
  });
  test("changing an installed form needs consent even with no new scope", () => {
    const changes: [string, (f: any) => void][] = [
      ["consent text", (f) => (f.consent.text = "Send me offers by email and text.")],
      ["new field", (f) => f.fields.push({ name: "birthday", type: "text", label: "Birthday" })],
      ["contact mapping", (f) => delete f.fields[0].contactField],
      ["event", (f) => delete f.event],
      ["label", (f) => (f.fields[1].label = "Email address")],
    ];
    for (const [what, change] of changes) {
      const f: any = signupForm();
      change(f);
      const report = validateUpgrade(withForms([signupForm()]), formsNext([f]));
      assert.deepEqual(report.errors, [], what);
      assert.deepEqual(report.addedScopes, [], what);
      assert.deepEqual(report.changedForms, ["signup"], what);
      assert.equal(report.needsConsent, true, what);
    }
  });
  test("the same form with its keys in another order is not a change", () => {
    const f: any = signupForm();
    const reordered = Object.fromEntries(Object.entries(f).reverse());
    reordered.fields = f.fields.map((x: any) => Object.fromEntries(Object.entries(x).reverse()));
    const report = validateUpgrade(withForms([f]), formsNext([reordered]));
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.changedForms, []);
    assert.equal(report.needsConsent, false);
  });
  test("removing a form and forms.collect needs no consent", () => {
    const report = validateUpgrade(
      withForms([signupForm()]),
      next(() => {}),
    );
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.changedForms, []);
    assert.deepEqual(report.removedScopes, ["forms.collect"]);
    assert.deepEqual(report.removedForms, ["signup"]);
    assert.equal(report.needsConsent, false);
  });
  test("a second form added next to an unchanged one lists only the new one", () => {
    const callback = { id: "callback", title: "Call me back", submitLabel: "Send", fields: [{ name: "phone", type: "tel", label: "Phone", required: true, contactField: "phone" }] };
    const report = validateUpgrade(withForms([signupForm()]), formsNext([signupForm(), callback]));
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.changedForms, ["callback"]);
    assert.deepEqual(report.removedForms, []);
  });
  test("version decreased", () => expectUpgrade(mutate((p) => (p.manifest.version = "1.1.0-beta.1")), "upgrade.version-not-greater"));
});

// Contract 0.3: a credential's header and scheme (issue #14).
describe("contract 0.3: credential header and scheme", () => {
  const withCred = (extra: Record<string, unknown>, version = "0.3", manifestVersion?: string) =>
    mutate((p) => {
      if (version === "0.3") downgrade(p, "0.3");
      else downgrade(p, version as "0.1" | "0.2");
      if (manifestVersion) p.manifest.version = manifestVersion;
      p.manifest.scopes.push("http.read");
      p.manifest.http = { allowedHosts: ["api.example.com"], credentials: [{ name: "key", description: "API key", hosts: ["api.example.com"], ...extra }] };
    });

  test("allowed: a custom header, another scheme or none; defaults stay Authorization: Bearer", () => {
    for (const extra of [{ header: "X-Api-Key" }, { scheme: "Basic" }, { header: "authorization", scheme: "" }, { header: "X-Auth", scheme: "Token" }, {}]) {
      assert.deepEqual(validateBundle(withCred(extra)).errors, [], JSON.stringify(extra));
    }
    assert.deepEqual(credentialWire({}), { header: "authorization", scheme: "Bearer" });
    assert.deepEqual(credentialWire({ header: "X-Api-Key" }), { header: "x-api-key", scheme: "" });
    assert.deepEqual(credentialWire({ scheme: "Basic" }), { header: "authorization", scheme: "Basic" });
    assert.equal(credentialPlaceholder({ name: "key" }), "Bearer <credential key>");
    assert.equal(credentialPlaceholder({ name: "key", header: "X-Api-Key" }), "<credential key>");
  });

  test("refused: header or scheme in a 0.2 bundle", () => {
    expectOnly(withCred({ header: "X-Api-Key" }, "0.2"), "manifest.contract-feature", { path: "/http/credentials/0/header" });
    expectOnly(withCred({ scheme: "Basic" }, "0.2"), "manifest.contract-feature", { path: "/http/credentials/0/scheme" });
  });

  test("refused: headers that frame, route or log the request, in any case", () => {
    for (const header of ["Host", "COOKIE", "content-length", "Transfer-Encoding", "Connection", "Proxy-Authorization", "proxy-anything", "Sec-Fetch-Site", "CF-Connecting-IP", "Content-Type", "X-Forwarded-For", "x-test-original-host"]) {
      expectOnly(withCred({ header }), "manifest.credential-header", { path: "/http/credentials/0/header" });
    }
  });

  test("refused: each prefix and name added in issue #174, in any case", () => {
    const names = ["X-Real-IP", "True-Client-IP", "Client-IP", "X-Original-URL", "X-Rewrite-URL", "Accept", "Range", "If-Match", "If-None-Match", "If-Modified-Since"];
    const prefixed = ["Content-Language", "content-disposition", "X-Forwarded-Port", "x-forwarded-server", "Proxy-Foo", "Sec-Foo", "CF-Foo"];
    for (const header of [...names, ...prefixed]) {
      expectOnly(withCred({ header }), "manifest.credential-header", { path: "/http/credentials/0/header" });
    }
  });

  test("refused: a header name or scheme that is not an HTTP token", () => {
    for (const header of ["X Api", "X-Api:", "", "X\nY", "x".repeat(65)]) expectOnly(withCred({ header }), "schema.pattern", { path: "/http/credentials/0/header" });
    for (const scheme of ["Bearer x", "<b>", "a\r\n", "Bas\u0000ic"]) expectOnly(withCred({ scheme }), "schema.pattern", { path: "/http/credentials/0/scheme" });
  });

  test("an upgrade that changes a credential's header or scheme needs consent; writing out the defaults does not", () => {
    const installed = withCred({});
    for (const extra of [{ header: "X-Api-Key" }, { scheme: "Basic" }, { scheme: "" }]) {
      const r = validateUpgrade(installed, withCred(extra, "0.3", "1.4.0"));
      assert.deepEqual(r.errors, [], JSON.stringify(extra));
      assert.deepEqual(r.changedCredentials, ["key"], JSON.stringify(extra));
      assert.equal(r.needsConsent, true);
    }
    const back = validateUpgrade(withCred({ header: "X-Api-Key" }), withCred({}, "0.3", "1.4.0"));
    assert.deepEqual(back.changedCredentials, ["key"], "moving the key back to Authorization is a change too");
    for (const extra of [{ header: "Authorization", scheme: "Bearer" }, { header: "AUTHORIZATION" }]) {
      const same = validateUpgrade(installed, withCred(extra, "0.3", "1.4.0"));
      assert.deepEqual(same.changedCredentials, [], JSON.stringify(extra));
      assert.equal(same.needsConsent, false);
    }
  });
});

describe("contract files stay consistent", () => {
  const manifestSchema = JSON.parse(read("contract/v0/manifest.schema.json"));
  const uiSchema = JSON.parse(read("contract/v0/ui.schema.json"));
  const types = read("contract/v0/types.ts");
  const doc = read("docs/contract.md");

  test("schemas use only keywords the interpreter enforces", () => {
    assert.deepEqual(unsupportedKeywords(manifestSchema), []);
    assert.deepEqual(unsupportedKeywords(uiSchema), []);
  });

  test("the interpreter rejects keywords it does not implement", () => {
    assert.deepEqual(unsupportedKeywords({ type: "string", format: "email" }), ['/format: unsupported keyword "format"']);
    assert.equal(unsupportedKeywords({ anyOf: [{}] }).length, 1);
    assert.equal(unsupportedKeywords({ $ref: "https://example.com/s.json" }).length, 1);
    assert.equal(unsupportedKeywords({ type: ["string", "null"] }).length, 1);
  });

  test("the interpreter checks the keywords it claims", () => {
    const s = { type: "object", required: ["a"], additionalProperties: false, properties: { a: { type: "integer", minimum: 1 }, b: { type: "string", maxLength: 2 } } };
    assert.deepEqual(validateSchema(s, { a: 1, b: "ab" }), []);
    assert.deepEqual(validateSchema(s, { a: 1.5 }).map((e) => e.keyword), ["type"]);
    assert.deepEqual(validateSchema(s, { b: "abc", c: 1 }).map((e) => e.keyword).sort(), ["additionalProperties", "maxLength", "required"]);
    assert.deepEqual(validateSchema({ type: "string", maxLength: 2 }, "\u{1F485}\u{1F485}"), [], "length counts code points");
  });

  test("each supported keyword has a failing case", () => {
    const cases: [string, object, unknown][] = [
      ["type", { type: "string" }, 1],
      ["enum", { enum: ["a", "b"] }, "c"],
      ["const", { const: "Form" }, "Kanban"],
      ["minLength", { minLength: 2 }, "a"],
      ["maxLength", { maxLength: 1 }, "ab"],
      ["pattern", { pattern: "^[a-z]+$" }, "A"],
      ["minimum", { minimum: 1 }, 0],
      ["maximum", { maximum: 1 }, 2],
      ["minItems", { minItems: 1 }, []],
      ["maxItems", { maxItems: 1 }, [1, 2]],
      ["uniqueItems", { uniqueItems: true }, [{ a: 1 }, { a: 1 }]],
      ["required", { required: ["a"] }, {}],
      ["required", { required: ["toString"] }, {}],
      ["additionalProperties", { properties: {}, additionalProperties: false }, { hasOwnProperty: 1 }],
      ["minProperties", { minProperties: 1 }, {}],
      ["maxProperties", { maxProperties: 1 }, { a: 1, b: 2 }],
      ["oneOf", { oneOf: [{ type: "string" }, { type: "integer" }] }, true],
      ["oneOf", { oneOf: [{ type: "number" }, { type: "integer" }] }, 1],
      ["false", { properties: { a: false } }, { a: 1 }],
    ];
    for (const [keyword, schema, value] of cases) {
      assert.deepEqual(validateSchema(schema, value).map((e) => e.keyword), [keyword], `${keyword} ${JSON.stringify(schema)}`);
    }
    // $ref resolves through $defs, and a missing target is reported up front.
    const withRef = { $defs: { n: { type: "integer" } }, properties: { a: { $ref: "#/$defs/n" } } };
    assert.deepEqual(validateSchema(withRef, { a: "x" }).map((e) => e.keyword), ["type"]);
    assert.deepEqual(unsupportedKeywords({ properties: { a: { $ref: "#/$defs/nope" } } }), ["#/$defs/nope: unresolved reference"]);
    assert.deepEqual(unsupportedKeywords({ $defs: { n: {} } }, { pluginSchema: true }), ['/$defs: unsupported keyword "$defs"']);
  });

  test("manifest scope enum matches scopes.json", () => {
    assert.deepEqual(manifestSchema.properties.scopes.items.enum, SCOPES.map((s) => s.name));
  });

  test("send, spend, publish and install scopes always require approval, and only those", () => {
    for (const s of SCOPES) {
      assert.equal(s.requiresApproval, ["send", "spend", "publish", "install"].includes(s.effect), s.name);
      for (const implied of s.implies) assert.ok(SCOPES.some((x) => x.name === implied), `${s.name} implies unknown ${implied}`);
    }
    // Implying a gated scope would let a plugin get it without the consent text.
    for (const s of SCOPES) for (const implied of s.implies) assert.equal(SCOPES.find((x) => x.name === implied)!.requiresApproval, false);
    assert.deepEqual(effectiveScopes(["crm.contacts.write"]), ["crm.contacts.read", "crm.contacts.write"]);
  });

  test("types.ts declares every scope, binding and method", () => {
    for (const s of SCOPES) {
      assert.match(types, new RegExp(`"${s.name.replace(/\./g, "\\.")}": \\{${s.binding ? ` ${s.binding}: ` : "\\}"}`), `ScopeBindings entry for ${s.name}`);
      for (const m of s.methods) assert.match(types, new RegExp(`\\n  ${m}\\(`), `method ${m} for ${s.name}`);
    }
  });

  test("every method of an approval scope returns a ticket, not a result", () => {
    // pages.publish may also refuse the page outright, with its problems and
    // no ticket (docs/public.md section 5); it never returns a result.
    const refusal: Record<string, string> = { "pages.publish": " \\| PublishRefused" };
    for (const s of SCOPES.filter((x) => x.requiresApproval)) {
      for (const m of s.methods) assert.match(types, new RegExp(`\\n  ${m}\\([^\\n]*\\): Promise<ApprovalTicket${refusal[s.name] ?? ""}>;`), `${s.name} ${m}`);
    }
    assert.match(types, /export interface PublishRefused \{\n  readonly ok: false;\n  readonly problems: PublishProblem\[\];\n\}/);
  });

  test("docs/contract.md shows each scope's consent text exactly", () => {
    for (const s of SCOPES) {
      assert.ok(doc.includes(`\`${s.name}\``), `doc names ${s.name}`);
      assert.ok(doc.includes(s.consent), `doc has the consent text of ${s.name}`);
    }
  });

  test("no em dashes in the contract text", () => {
    for (const f of ["docs/contract.md", "contract/v0/scopes.json", "contract/v0/manifest.schema.json", "contract/v0/ui.schema.json", "contract/v0/types.ts"]) {
      assert.ok(!read(f).includes("—"), f);
    }
  });

  test("cron parser", () => {
    assert.equal(cronProblem("0 9 * * 1-5"), null);
    assert.equal(cronProblem("*/15 * * * *"), null);
    assert.equal(cronProblem("0 9 1,15 * *"), null);
    assert.match(cronProblem("0 9 * * 7")!, /day of week/);
    assert.match(cronProblem("0 9 * JAN *")!, /month/);
    assert.match(cronProblem("5-1 * * * *")!, /backwards/);
    assert.match(cronProblem("*/0 * * * *")!, /step/);
  });
});

// Contract 0.3: per-action roles (issue #22).
describe("contract 0.3: per-action roles", () => {
  const v03 = (p: Parts) => downgrade(p, "0.3");
  const withRoles = (roles: unknown, version = v03) => mutate((p) => (version(p), (p.manifest.actions[0].roles = roles)));

  test("a 0.3 bundle may limit an action to some roles", () => assert.deepEqual(validateBundle(withRoles(["owner", "marketer"])).errors, []));
  test("a 0.1 or 0.2 bundle cannot", () => expectOnly(withRoles(["owner"], (p) => downgrade(p, "0.2")), "manifest.contract-feature", { path: "/actions/0/roles" }));
  test("the list must include owner", () => expectOnly(withRoles(["marketer", "staff"]), "manifest.action-roles", { path: "/actions/0/roles" }));
  test("only the three roles", () => expectOnly(withRoles(["owner", "admin"]), "schema.enum", { path: "/actions/0/roles/1" }));

  const upgrade = (from: unknown, to: unknown) =>
    validateUpgrade(
      withRoles(from),
      mutate((p) => {
        v03(p);
        p.manifest.version = "1.4.0";
        if (to === undefined) delete p.manifest.actions[0].roles;
        else p.manifest.actions[0].roles = to;
      }),
    );
  test("an upgrade that lets more roles run an action needs consent", () => {
    const name = JSON.parse(example()["manifest.json"]).actions[0].name;
    for (const to of [["owner", "staff"], undefined]) {
      const r = upgrade(["owner"], to);
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.widenedRoles, [name], JSON.stringify(to));
      assert.equal(r.needsConsent, true);
    }
  });
  test("renaming an action that had roles to one with wider roles needs consent", () => {
    const r = validateUpgrade(
      withRoles(["owner"]),
      mutate((p) => {
        v03(p);
        p.manifest.version = "1.4.0";
        const a = p.manifest.actions[0];
        const old = a.name;
        a.name = "renamedAction";
        delete a.roles;
        p.files["worker.ts"] = p.files["worker.ts"].replace(`${old}(`, "renamedAction(");
        for (const page of p.ui.pages) for (const c of page.components) for (const k of ["action", "source", "move"]) if (c[k] === old) c[k] = "renamedAction";
        for (const w of p.manifest.workflows ?? []) for (const s of w.steps) if (s.call === old) s.call = "renamedAction";
      }),
    );
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.widenedRoles, ["renamedAction"]);
    assert.equal(r.needsConsent, true);
  });
  test("narrowing the roles needs no consent", () => {
    const r = upgrade(["owner", "marketer"], ["owner"]);
    assert.deepEqual(r.widenedRoles, []);
    assert.equal(r.needsConsent, false);
  });
});

// Contract 0.3: read scopes on emitted events (issue #12).
describe("contract 0.3: readScopes on emitted events", () => {
  const withReadScopes = (readScopes: unknown, version = "0.3") =>
    mutate((p) => (downgrade(p, version as "0.1" | "0.2" | "0.3"), (p.manifest.events.emits[0].readScopes = readScopes)));

  test("a 0.3 emitter may declare them", () => assert.deepEqual(validateBundle(withReadScopes(["crm.contacts.read"])).errors, []));
  test("a 0.1 or 0.2 bundle cannot", () => expectOnly(withReadScopes(["crm.contacts.read"], "0.2"), "manifest.contract-feature", { path: "/events/emits/0/readScopes" }));
  test("only the CRM read scopes", () => expectOnly(withReadScopes(["crm.contacts.write"]), "schema.enum", { path: "/events/emits/0/readScopes/0" }));

  test("missingEventScopes: what a subscriber of any version lacks; a write scope counts for its read", () => {
    const emitter = { contractVersion: "0.3", name: "em", version: "1.0.0", scopes: [], actions: [], events: { emits: [{ type: "em.ping", readScopes: ["crm.contacts.read"] }, { type: "em.open" }] } };
    const sub = (scopes: string[]) => ({ contractVersion: "0.1", name: "sub", version: "1.0.0", scopes: ["events.subscribe", ...scopes], actions: [], events: { subscribes: ["em.ping", "em.open"] } });
    assert.deepEqual(missingEventScopes(sub([]), [emitter]), [{ type: "em.ping", missing: ["crm.contacts.read"] }]);
    assert.deepEqual(missingEventScopes(sub(["crm.contacts.read"]), [emitter]), []);
    assert.deepEqual(missingEventScopes(sub(["crm.contacts.write"]), [emitter]), []);
    assert.deepEqual(missingEventScopes(sub([]), []), [], "an emitter that is not installed declares nothing");
  });

  test("a public form's event needs crm.contacts.read even when the emitter declares nothing (issue #177)", () => {
    const emitter = { contractVersion: "0.3", name: "em", version: "1.0.0", scopes: [], actions: [], events: { emits: [{ type: "em.lead" }] }, public: { forms: [{ id: "lead", event: "em.lead" }] } };
    const sub = { contractVersion: "0.1", name: "sub", version: "1.0.0", scopes: ["events.subscribe"], actions: [], events: { subscribes: ["em.lead"] } };
    assert.deepEqual(missingEventScopes(sub, [emitter as any]), [{ type: "em.lead", missing: ["crm.contacts.read"] }]);
  });

  describe("an upgrade that drops or loosens readScopes (issue #177)", () => {
    const installed = mutate((p) => {
      downgrade(p, "0.3");
      p.manifest.version = "1.2.0";
      p.manifest.events.emits[0].readScopes = ["crm.contacts.read", "crm.timeline.read"];
    });
    const upgraded = (readScopes: string[] | undefined) =>
      validateUpgrade(
        installed,
        mutate((p) => {
          downgrade(p, "0.3");
          p.manifest.version = "1.4.0";
          if (readScopes) p.manifest.events.emits[0].readScopes = readScopes;
        }),
      );
    const type = JSON.parse(installed["manifest.json"]).events.emits[0].type;
    test("dropping them lists the event", () => {
      const r = upgraded(undefined);
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.loosenedEvents, [type]);
    });
    test("listing fewer lists the event; the same or more does not", () => {
      assert.deepEqual(upgraded(["crm.contacts.read"]).loosenedEvents, [type]);
      assert.deepEqual(upgraded(["crm.contacts.read", "crm.timeline.read"]).loosenedEvents, []);
      assert.deepEqual(upgraded(["crm.contacts.read", "crm.timeline.read", "crm.deals.read"]).loosenedEvents, []);
    });
  });
});

// Contract 0.4: automations approved as a whole (issue #167).
describe("contract 0.4: automations", () => {
  const auto = (change: (a: any, p: Parts) => void) => mutate((p) => change(p.manifest.automations[0], p));
  test("salon-walkin declares its follow-up as an automation", () => {
    const m = JSON.parse(example()["manifest.json"]);
    assert.equal(m.automations[0].name, "followUp");
    assert.deepEqual(m.automations[0].trigger, { action: "checkIn" });
  });
  test("a 0.3 bundle cannot declare automations", () => expectOnly(mutate((p) => ((p.manifest.contractVersion = "0.3"), (p.ui.contractVersion = "0.3"))), "manifest.contract-feature", { path: "/automations" }));
  test("the workflow must exist", () => expectOnly(auto((a) => (a.workflow = "nothing")), "manifest.automation-workflow", { path: "/automations/0/workflow" }));
  test("an action trigger must be a command action", () => expectOnly(auto((a) => (a.trigger = { action: "listVisits" })), "manifest.automation-trigger", { path: "/automations/0/trigger/action" }));
  test("an event trigger must be subscribed", () => expectOnly(auto((a) => (a.trigger = { event: "crm.contact.created" })), "manifest.automation-trigger", { path: "/automations/0/trigger/event" }));
  test("a cron trigger must exist", () => expectOnly(auto((a) => (a.trigger = { cron: "nightly" })), "manifest.automation-trigger", { path: "/automations/0/trigger/cron" }));
  test("a trigger is exactly one kind", () => {
    const { errors } = validateBundle(auto((a) => (a.trigger = { action: "checkIn", cron: "nightly" })));
    assert.ok(errors.length > 0 && errors.every((e) => e.path.startsWith("/automations/0/trigger")), show(errors));
  });
  test("a message must come from a call step of the workflow", () => expectOnly(auto((a) => (a.messages[0].action = "checkIn")), "manifest.automation-message", { path: "/automations/0/messages/0/action" }));
  test("a text message has no subject", () => expectOnly(auto((a) => (a.messages[1].subject = "Refill")), "manifest.automation-message", { path: "/automations/0/messages/1/subject" }));
  test("a message class must be declared", () => expectOnly(auto((a) => (a.messages[1].messageClass = "receipt")), "manifest.automation-message", { path: "/automations/0/messages/1/messageClass" }));
  test("the same message twice", () => expectOnly(auto((a) => a.messages.push({ ...a.messages[0] })), "manifest.duplicate-name", { path: "/automations/0/messages/2" }));
  test("two automations with one name", () => expectOnly(mutate((p) => p.manifest.automations.push({ ...p.manifest.automations[0] })), "manifest.duplicate-name", { path: "/automations/1/name" }));
  describe("a message written from a template (issue #159)", () => {
    const withTemplate = (template: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      auto((a) => a.messages.push({ action: "sendRefillReminder", channel: "sms", template, ...extra }));
    test("may use the kernel's blanks", () =>
      assert.deepEqual(validateBundle(withTemplate({ body: "Hi {{ contact.firstName | there }}, book your refill at {{ business.name }}." })).errors, []));
    test("may not use values", () => expectOnly(withTemplate({ body: "Hi, {{ values.offer }}" }), "manifest.automation-message", { path: "/automations/0/messages/2/template/body" }));
    test("may not use contact fields, nor anything but the four blanks", () => {
      for (const body of ["Your shade: {{ contact.fields.nailShade | coral }}", "Hi {{contact.email}}", "Hi {{ contact.name }}, open {{ unclosed"])
        expectOnly(withTemplate({ body }), "manifest.automation-message", { path: "/automations/0/messages/2/template/body" });
    });
    test("a text message template has no subject", () => expectOnly(withTemplate({ subject: "Refill", body: "Hi" }), "manifest.automation-message", { path: "/automations/0/messages/2/template/subject" }));
    test("a body and a template together", () => {
      const { errors } = validateBundle(withTemplate({ body: "Hi" }, { body: "Hi" }));
      assert.ok(errors.length > 0 && errors.every((e) => e.path.startsWith("/automations/0/messages/2")), show(errors));
    });
  });
  test("needs notify.contact", () => {
    const { errors } = validateBundle(mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "notify.contact"))));
    assert.ok(errors.some((e) => e.path === "/automations"), show(errors));
  });
  describe("upgrades", () => {
    const next = (change: (a: any, p: Parts) => void) => auto((a, p) => ((p.manifest.version = "1.4.0"), change(a, p)));
    test("the same automation, keys in another order, is not a change", () => {
      const r = validateUpgrade(example(), next((a, p) => (p.manifest.automations[0] = Object.fromEntries(Object.entries(a).reverse()))));
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.changedAutomations, []);
    });
    test("a changed text, trigger, step or class is a change, and needs no install consent", () => {
      const changes: ((a: any, p: Parts) => void)[] = [
        (a) => (a.messages[1].body += " Thanks!"),
        (a) => (a.trigger = { action: "sendAftercare" }),
        (_a, p) => (p.manifest.workflows[0].steps[2] = { sleep: "16 days" }),
        (_a, p) => (p.manifest.transactionalMessages[0].description += " Really."),
        (a) => (a.title = "Follow-up"),
      ];
      for (const change of changes) {
        const r = validateUpgrade(example(), next(change));
        assert.deepEqual(r.errors, [], String(change));
        assert.deepEqual(r.changedAutomations, ["followUp"], String(change));
        if (!String(change).includes("transactionalMessages")) assert.equal(r.needsConsent, false, String(change));
      }
    });
    test("dropping an automation lists it", () => {
      const r = validateUpgrade(example(), mutate((p) => ((p.manifest.version = "1.4.0"), delete p.manifest.automations)));
      assert.deepEqual(r.changedAutomations, ["followUp"]);
    });
  });
});

// Contract 0.4: contact fields declared by plugins (issue #168).
describe("contract 0.4: contactFields", () => {
  const FIELDS = [
    { name: "nailShade", title: "Nail shade", type: "text" },
    { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
  ];
  const withFields = (fields: unknown, o: { version?: string; scope?: boolean } = {}) =>
    mutate((p) => {
      p.manifest.contractVersion = p.ui.contractVersion = o.version ?? "0.4";
      if (o.version === "0.3") delete p.manifest.automations;
      if (o.scope !== false) p.manifest.scopes.push("crm.fields.write");
      if (fields !== undefined) p.manifest.contactFields = fields;
    });

  test("a 0.4 bundle may declare contact fields with crm.fields.write", () => assert.deepEqual(validateBundle(withFields(FIELDS)).errors, []));
  test("a 0.3 bundle cannot use them", () => {
    const scopeAt = JSON.parse(withFields(FIELDS)["manifest.json"]).scopes.length - 1;
    const { errors } = validateBundle(withFields(FIELDS, { version: "0.3" }));
    assert.deepEqual(errors.map((e) => [e.code, e.path]).sort(), [["manifest.contract-feature", "/contactFields"], ["manifest.contract-feature", `/scopes/${scopeAt}`]].sort());
  });
  test("contactFields need the scope, and the scope needs contactFields", () => {
    expectOnly(withFields(FIELDS, { scope: false }), "manifest.scope-missing", { path: "/contactFields" });
    expectOnly(withFields(undefined), "manifest.contact-field", { path: "/scopes" });
  });
  test("options go with choice fields only", () => {
    expectOnly(withFields([{ name: "tier", title: "Membership", type: "choice" }]), "manifest.contact-field", { path: "/contactFields/0" });
    expectOnly(withFields([{ name: "shade", title: "Shade", type: "text", options: ["a"] }]), "manifest.contact-field", { path: "/contactFields/0/options" });
  });
  test("names are unique identifiers; at most 20 fields; only the five types", () => {
    expectOnly(withFields([FIELDS[0], { ...FIELDS[0], title: "Again" }]), "manifest.duplicate-name", { path: "/contactFields/1/name" });
    expectOnly(withFields([{ ...FIELDS[0], name: "nail-shade" }]), "schema.pattern", { path: "/contactFields/0/name" });
    expectOnly(withFields([{ ...FIELDS[0], type: "email" }]), "schema.enum", { path: "/contactFields/0/type" });
    expectOnly(withFields(Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, title: `F${i}`, type: "number" }))), "schema.maxItems", { path: "/contactFields" });
  });
  test("contactFieldProblem: the one value check", () => {
    const f = (type: string, options?: string[]) => ({ name: "x", title: "X", type, ...(options ? { options } : {}) }) as Parameters<typeof contactFieldProblem>[0];
    assert.equal(contactFieldProblem(f("text"), "coral"), null);
    assert.match(contactFieldProblem(f("text"), "")!, /text field/);
    assert.match(contactFieldProblem(f("text"), "x".repeat(501))!, /text field/);
    assert.equal(contactFieldProblem(f("number"), -1.5), null);
    assert.match(contactFieldProblem(f("number"), Infinity)!, /number field/);
    assert.match(contactFieldProblem(f("number"), "3")!, /number field/);
    assert.equal(contactFieldProblem(f("boolean"), false), null);
    assert.match(contactFieldProblem(f("boolean"), 0)!, /boolean field/);
    assert.equal(contactFieldProblem(f("date"), "2028-02-29"), null);
    for (const bad of ["2026-02-29", "2026-13-01", "2026-1-01", "2026-12-11T00:00:00Z"]) assert.match(contactFieldProblem(f("date"), bad)!, /date field/, bad);
    assert.equal(contactFieldProblem(f("choice", ["a", "b"]), "b"), null);
    assert.match(contactFieldProblem(f("choice", ["a", "b"]), "c")!, /choice field/);
  });

  const up = (from: unknown, to: unknown) => {
    const r = validateUpgrade(
      withFields(from),
      mutate((p) => {
        p.manifest.contractVersion = p.ui.contractVersion = "0.4";
        p.manifest.version = "1.4.0";
        p.manifest.scopes.push("crm.fields.write");
        p.manifest.contactFields = to;
      }),
    );
    assert.deepEqual(r.errors, []);
    return r;
  };
  test("an upgrade lists new and changed fields (consent) and removed ones (no consent)", () => {
    const r = up(FIELDS, [{ ...FIELDS[0], title: "Shade" }, { name: "visits", title: "Visits", type: "number" }]);
    assert.deepEqual(r.changedFields, ["nailShade", "visits"]);
    assert.deepEqual(r.removedFields, ["tier"]);
    assert.equal(r.needsConsent, true);
    const removedOnly = up(FIELDS, [FIELDS[0]]);
    assert.deepEqual([removedOnly.changedFields, removedOnly.removedFields, removedOnly.needsConsent], [[], ["tier"], false]);
    const reordered = up(FIELDS, [{ type: "text", title: "Nail shade", name: "nailShade" }, FIELDS[1]]);
    assert.deepEqual([reordered.changedFields, reordered.needsConsent], [[], false], "key order is no change");
  });
});

// Contract 0.4: segments (issue #158).
describe("contract 0.4: segment scopes", () => {
  const withScope = (scope: string, version: string) =>
    mutate((p) => {
      p.manifest.contractVersion = p.ui.contractVersion = version;
      p.manifest.scopes.push(scope);
    });
  for (const scope of ["crm.segments.read", "crm.segments.write"]) {
    test(`${scope} needs 0.4`, () => {
      assert.deepEqual(validateBundle(withScope(scope, "0.4")).errors, []);
      const at = JSON.parse(withScope(scope, "0.4")["manifest.json"]).scopes.length - 1;
      expectOnly(withScope(scope, "0.3"), "manifest.contract-feature", { path: `/scopes/${at}` });
    });
  }
  test("crm.segments.write implies crm.segments.read; neither is gated", () => {
    assert.deepEqual(effectiveScopes(["crm.segments.write"]), ["crm.segments.read", "crm.segments.write"]);
    assert.deepEqual(bindingsFor(["crm.segments.write"]), { CRM: ["countSegment", "deleteSegment", "listSegments", "saveSegment"] });
    for (const s of SCOPES.filter((x) => x.name.startsWith("crm.segments."))) assert.equal(s.requiresApproval, false);
  });
});

// Contract 0.5: the store (docs/store.md section 5) and the View component.
describe("contract 0.5: store and View", () => {
  const STORE = { kinds: [{ name: "shade", title: "Shade", plural: "Shades", fields: [{ name: "hex", title: "Colour", type: "text" }] }], fields: [{ kind: "template", name: "season", title: "Season", type: "choice", options: ["winter", "summer"] }] };
  const withStore = (store: unknown, o: { version?: string; scope?: boolean } = {}) =>
    mutate((p) => {
      p.manifest.contractVersion = p.ui.contractVersion = o.version ?? "0.5";
      if (o.scope !== false) p.manifest.scopes.push("store.write");
      if (store !== undefined) p.manifest.store = store;
    });
  test("a 0.5 bundle may declare kinds and fields with store.write", () => assert.deepEqual(validateBundle(withStore(STORE)).errors, []));
  test("a 0.4 bundle cannot", () => {
    const codes = validateBundle(withStore(STORE, { version: "0.4" })).errors.map((e) => e.code);
    assert.ok(codes.includes("manifest.contract-feature"), JSON.stringify(codes));
  });
  test("store needs store.write", () => assert.ok(validateBundle(withStore(STORE, { scope: false })).errors.some((e) => e.code === "manifest.scope-missing")));
  test("a field only on a built-in kind, never required; a link to a kind that exists", () => {
    const bad = { fields: [{ kind: "contact", name: "x", title: "X", type: "text" }, { kind: "template", name: "y", title: "Y", type: "text", required: true }, { kind: "campaign", name: "z", title: "Z", type: "link", to: "nothing" }] };
    const paths = validateBundle(withStore(bad)).errors.filter((e) => e.code === "manifest.store").map((e) => e.path).sort();
    assert.deepEqual(paths, ["/store/fields/0/kind", "/store/fields/1/required", "/store/fields/2/to"]);
  });
  test("a View needs 0.5 and a query source", () => {
    const withView = (version: string) =>
      mutate((p) => {
        p.manifest.contractVersion = p.ui.contractVersion = version;
        p.ui.pages[0].components.push({ type: "View", id: "editor", title: "Editor", source: p.manifest.actions.find((a: { kind: string }) => a.kind === "query").name });
      });
    assert.deepEqual(validateBundle(withView("0.5")).errors, []);
    assert.ok(validateBundle(withView("0.4")).errors.some((e) => e.code === "manifest.contract-feature"));
  });
});
