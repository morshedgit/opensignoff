// Issue #2: plugin contract v0. Pure Node tests of the schemas, the scope
// list, the type declarations and the bundle validator. Run with `npm test`.
//
// Every invalid bundle is the valid example bundle plus one mutation, built
// in memory, so each negative case fails for exactly the rule it names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { EXAMPLE_DIR, readPluginBundle } from "./plugin-bundle.ts";
import { unsupportedKeywords, validateSchema } from "../contract/v0/jsonschema.ts";
import {
  bindingsFor,
  contactFieldProblem,
  credentialPlaceholder,
  credentialWire,
  cronProblem,
  effectiveScopes,
  layoutWarnings,
  MAX_UNGROUPED_FIELDS,
  missingEventScopes,
  PAGE_CHECK_SKIPPED,
  pagePathProblem,
  SCOPES,
  stripJsComments,
  crossPluginRefs,
  storeKindLiterals,
  usesCovering,
  usesLosses,
  validateBundle,
  uiComponents,
  validateUpgrade,
  type Bundle,
  type BundleError,
} from "../contract/v0/validate.ts";
import { MAX_ICON_ATTRIBUTE_CHARS, MAX_ICON_PNG_BYTES, MAX_ICON_PNG_SIDE, MAX_ICON_SVG_BYTES, MIN_ICON_PNG_SIDE, svgProblems } from "../contract/v0/icon.ts";

// The start of a PNG (signature and IHDR) of the given size, as base64:
// all the validator reads. `extra` pads it with zero bytes.
function pngBase64(width: number, height: number, extra = 0): string {
  const b = new Uint8Array(33 + extra);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return Buffer.from(b).toString("base64");
}

// LF-normalised so the regexes below hold in a CRLF checkout (issue #90).
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
// The reference bundle is the event-checkin plugin (issue #5).
function example(): Bundle {
  return readPluginBundle("event-checkin");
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

const worker = (p: Parts, code: string) => (p.files["worker.ts"] = `${code}\n${p.files["worker.ts"]}`);

describe("valid bundle", () => {
  test("the event-checkin example passes with no errors", () => {
    const report = validateBundle(example());
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    assert.equal(report.manifest?.name, "event-checkin");
  });

  test("it receives exactly the stubs its scopes grant", () => {
    const { scopes } = JSON.parse(example()["manifest.json"]);
    assert.deepEqual(bindingsFor(scopes), {
      CRM: ["appendHistory", "findContacts", "getContact", "searchContacts", "upsertContact"],
      EVENTS: ["emit"],
      GATE: ["ask", "checkPlaceholders", "send", "sendStatus", "status", "triggers"],
      STORE: ["delete", "get", "list", "save"],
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
    files["manifest.json"] = "{ name: studio }";
    expectOnly(files, "json.parse", { file: "manifest.json" });
  });
});

describe("manifest.json schema", () => {
  test("missing required field", () => expectOnly(mutate((p) => delete p.manifest.actions), "schema.required", { file: "manifest.json", path: "" }));
  test("a plugin cannot switch approval off: extra manifest field", () =>
    expectOnly(mutate((p) => (p.manifest.requiresApproval = false)), "schema.additionalProperties", { path: "/requiresApproval" }));
  test("a plugin cannot switch approval off: scope given as an object", () =>
    expectOnly(mutate((p) => (p.manifest.scopes[4] = { name: "gate.send", requiresApproval: false })), "schema.type", { path: "/scopes/4" }));
  test("unknown scope", () => expectOnly(mutate((p) => p.manifest.scopes.push("crm.contacts.delete")), "schema.enum", { path: "/scopes/6" }));
  test("duplicate scope", () => expectOnly(mutate((p) => p.manifest.scopes.push("events.emit")), "schema.uniqueItems", { path: "/scopes/6" }));
  test("bad plugin name", () => {
    const files = mutate((p) => (p.manifest.name = "Studio_Visitor"));
    const { errors } = validateBundle(files);
    assert.ok(errors.some((e) => e.code === "schema.pattern" && e.path === "/name"), show(errors));
  });
  test("bad version", () => expectOnly(mutate((p) => (p.manifest.version = "1.1")), "schema.pattern", { path: "/version" }));
  test("a contract version other than the kernel's", () => {
    for (const v of ["1.0", "0.6", "0.8"]) expectOnly(mutate((p) => (p.manifest.contractVersion = v)), "schema.const", { path: "/contractVersion" });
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
  test("emits events without events.emit", () =>
    expectOnly(mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "events.emit"))), "manifest.scope-missing", { path: "/events/emits" }));
  test("subscribes without events.subscribe", () =>
    expectOnly(mutate((p) => (p.manifest.events.subscribes = ["crm.contact.created"])), "manifest.scope-missing", { path: "/events/subscribes" }));
  test("workflows without workflows.run", () =>
    expectOnly(mutate((p) => (p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "workflows.run"))), "manifest.scope-missing", { path: "/workflows" }));
  test("http.website: one website an Owner names, with or without allowedHosts; needs http.read, plain words, and consent when an update adds it", () => {
    const withSite = (website: unknown, hosts: string[] = [], scope = "http.read") => mutate((p) => { p.manifest.scopes.push(scope); p.manifest.http = { allowedHosts: hosts, website }; });
    assert.deepEqual(validateBundle(withSite({ label: "Your blog", example: "https://example.com/feed" })).errors, []);
    assert.deepEqual(validateBundle(withSite({ label: "Your blog" }, ["api.example.com"])).errors, []);
    expectOnly(withSite(undefined), "manifest.http-hosts-required", { path: "/http/allowedHosts" });
    expectOnly(withSite({ label: "Your\u202eblog" }), "manifest.http-website", { path: "/http/website/label" });
    expectOnly(withSite({ label: "Your blog" }, [], "http.write"), "manifest.scope-missing", { path: "/http/website" });
    const bump = (b: Bundle) => ({ ...b, "manifest.json": JSON.stringify({ ...JSON.parse(b["manifest.json"]), version: "99.0.0" }) });
    assert.equal(validateUpgrade(withSite(undefined, ["api.example.com"]), bump(withSite({ label: "Your blog" }, ["api.example.com"]))).needsConsent, true);
    assert.equal(validateUpgrade(withSite({ label: "Your blog" }), bump(withSite({ label: "Your blog" }))).needsConsent, false);
  });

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
    expectOnly(mutate((p) => (p.manifest.actions[0].inputSchema.properties.interest.pattern = "^(a+)+$")), "manifest.plugin-schema", { path: "/actions/0/inputSchema" }));
  test("a 60000-level payloadSchema is reported, not a stack overflow", () => {
    const deep = '{"items":'.repeat(60000) + "{}" + "}".repeat(60000);
    const files = example();
    files["manifest.json"] = files["manifest.json"].replace('"description": "A visitor was checked in."', `"description": "A visitor was checked in.", "payloadSchema": ${deep}`);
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
      p.manifest.events.subscribes = ["crm.timeline.appended"];
    };
    expectOnly(mutate(sub), "manifest.scope-missing", { path: "/events/subscribes/0" });
    assert.deepEqual(validateBundle(mutate((p) => (sub(p), p.manifest.scopes.push("crm.timeline.read")))).errors, []);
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

  test("subscribing to another plugin's event needs only events.subscribe", () => {
    const files = mutate((p) => {
      p.manifest.scopes.push("events.subscribe");
      p.manifest.events.subscribes = ["booking.confirmed"];
      p.manifest.uses = [{ plugin: "booking", events: ["booking.confirmed"] }];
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
  test("workflow calls an unknown action", () => expectOnly(mutate((p) => (p.manifest.workflows[0].steps[1] = { call: "sendPostcard" })), "manifest.workflow-call", { path: "/workflows/0/steps/1/call" }));
  test("a workflow sleep over 365 days is refused (issue #325)", () => {
    expectOnly(mutate((p) => (p.manifest.workflows[0].steps[0] = { sleep: "53 weeks" })), "manifest.workflow-sleep", { path: "/workflows/0/steps/0/sleep" });
    expectOnly(mutate((p) => (p.manifest.workflows[0].steps[0] = { sleep: "9999 hours" })), "manifest.workflow-sleep", { path: "/workflows/0/steps/0/sleep" });
    assert.deepEqual(validateBundle(mutate((p) => (p.manifest.workflows[0].steps[0] = { sleep: "365 days" }))).errors, []);
  });
  test("workflow calls a query action", () => expectOnly(mutate((p) => (p.manifest.workflows[0].steps[1] = { call: "listVisits" })), "manifest.workflow-call", { path: "/workflows/0/steps/1/call" }));
});

describe("page paths", () => {
  test("page paths the rules allow", () => {
    for (const path of ["/holidays-thanks", "/a", "/offers/2026/winter", `/${"a".repeat(99)}`]) assert.equal(pagePathProblem(path), null, path);
    assert.match(pagePathProblem(`/${"a".repeat(100)}`)!, /at most 100/);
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
        p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "gate.send");
        for (const k of p.manifest.store.kinds) delete k.approval;
      }),
      "ui.approval-scope",
      { path: "/pages/1/components/1" },
    ));
});

// Contract 0.4 (issue #154): a StatCard on Home.
describe("ui.json Home cards", () => {
  test("a StatCard may be put on Home", () => assert.deepEqual(validateBundle(mutate((p) => (p.ui.pages[0].components[0].home = true))).errors, []));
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
    ["dynamic import with a space", 'const m = await import ("lodash");', "worker.dynamic-import"],
    ["dynamic import in a spread", 'const m = { ...import("lodash") };', "worker.dynamic-import"],
    ["dynamic import as a spread argument", 'f(...import("lodash"));', "worker.dynamic-import"],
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
  test("a dynamic import on a later line is refused there", () =>
    expectOnly(mutate((p) => worker(p, 'const x = 1;\nconst m = await import(\n  "lodash");')), "worker.dynamic-import", { file: "worker.ts", path: "line 2" }));
  test("MEDIA.import(...) is a method call, not a dynamic import (issue #279)", () => {
    for (const code of ['const f = (ctx: any) => ctx.env.MEDIA.import({ url: "https://files.example.com/a.png" });', 'const g = (m: any) => m?.import({ url: "x" });']) {
      assert.deepEqual(validateBundle(mutate((p) => worker(p, code))).errors, [], code);
    }
  });
  test("regex literals do not hide code from the comment stripper (issue #282)", () => {
    for (const code of [
      'const r=/[/*]/; import("e"); /*]*/',
      "const r = /\\/*/; import('e'); /* x */",
      "const r = /a/g; import('e');",
      "const t = typeof /x/; import('e');",
      "function f() { return /\\//.test(a); }\nimport('e');",
      "const a = 1, b = 2, c = 3; const d = a / b / c; import('e');",
      "const d = (a) / 2; const e = b[0] / 2; import('e');",
      "if (a) /[/*]/.exec(b); import(\"e\"); /*]*/",
      "while (a) /[/*]/.exec(b); import(\"e\"); /*]*/",
      "for (;;) /[/*]/.exec(b); import(\"e\"); /*]*/",
      "if (f(x)) /[/*]/.exec(b); import(\"e\"); /*]*/",
      "const q = (a) /[/*]/ 1; import(\"e\"); /*]*/",
    ]) {
      expectOnly(mutate((p) => worker(p, code)), "worker.dynamic-import");
    }
  });
  test("division is not read as a regex, and a regex keeps its text", () => {
    assert.equal(stripJsComments("a / b / c // x"), "a / b / c     ");
    assert.equal(stripJsComments("x = /[/*]/g; // c"), "x = /[/*]/g;     ");
    assert.equal(stripJsComments("return /a\\/b/ /* c */"), "return /a\\/b/        ");
    assert.equal(stripJsComments("x = a++ / 2 / 3; // c"), "x = a++ / 2 / 3;     ");
  });
  test("the comment stripper is linear on a 1 MB worst case", () => {
    for (const unit of ["=/", "(/[", "/", "a/[\\", "=/ ", "return /\\"]) {
      const src = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const started = Date.now();
      stripJsComments(src);
      assert.ok(Date.now() - started < 1000, `${unit}: ${Date.now() - started} ms`);
    }
  });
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
        p.manifest.uses = [{ plugin: "booking", events: ["booking.confirmed"] }];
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
        p.manifest.name = "studio-checkin";
        p.manifest.events.emits[0].type = "studio-checkin.checked_in";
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
  test("version decreased", () => expectUpgrade(mutate((p) => (p.manifest.version = "1.1.0-beta.1")), "upgrade.version-not-greater"));
});

// Contract 0.3: a credential's header and scheme (issue #14).
describe("contract 0.3: credential header and scheme", () => {
  const withCred = (extra: Record<string, unknown>, manifestVersion?: string) =>
    mutate((p) => {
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
      const r = validateUpgrade(installed, withCred(extra, "1.4.0"));
      assert.deepEqual(r.errors, [], JSON.stringify(extra));
      assert.deepEqual(r.changedCredentials, ["key"], JSON.stringify(extra));
      assert.equal(r.needsConsent, true);
    }
    const back = validateUpgrade(withCred({ header: "X-Api-Key" }), withCred({}, "1.4.0"));
    assert.deepEqual(back.changedCredentials, ["key"], "moving the key back to Authorization is a change too");
    for (const extra of [{ header: "Authorization", scheme: "Bearer" }, { header: "AUTHORIZATION" }]) {
      const same = validateUpgrade(installed, withCred(extra, "1.4.0"));
      assert.deepEqual(same.changedCredentials, [], JSON.stringify(extra));
      assert.equal(same.needsConsent, false);
    }
  });

  // Added since 0.7 (issue #353): a key the gateway signs with AWS
  // Signature Version 4.
  test("an s3-sigv4 key: Authorization with the signature, no header or scheme of its own, and a change of kind needs consent", () => {
    assert.deepEqual(validateBundle(withCred({ kind: "s3-sigv4" })).errors, []);
    assert.deepEqual(credentialWire({ kind: "s3-sigv4" }), { header: "authorization", scheme: "AWS4-HMAC-SHA256" });
    assert.equal(credentialPlaceholder({ name: "key", kind: "s3-sigv4" }), "AWS4-HMAC-SHA256 <credential key>");
    expectOnly(withCred({ kind: "s3-sigv4", header: "X-Api-Key" }), "manifest.credential-kind", { path: "/http/credentials/0" });
    expectOnly(withCred({ kind: "s3-sigv4", scheme: "Bearer" }), "manifest.credential-kind", { path: "/http/credentials/0" });
    expectOnly(withCred({ kind: "not-a-kind" }), "schema.enum", { path: "/http/credentials/0/kind" });
    for (const [from, to] of [[{}, { kind: "s3-sigv4" }], [{ kind: "s3-sigv4" }, {}], [{ scheme: "AWS4-HMAC-SHA256" }, { kind: "s3-sigv4" }]]) {
      const r = validateUpgrade(withCred(from), withCred(to, "1.4.0"));
      assert.deepEqual(r.changedCredentials, ["key"], JSON.stringify([from, to]));
      assert.equal(r.needsConsent, true);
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

  test("every request method of an approval scope returns a ticket, not a result", () => {
    for (const m of ["ask(request: { readonly item: string })", "publish(request: PublishRequest)", "send(request: HttpSendRequest)"]) {
      assert.ok(types.includes(`\n  ${m}: Promise<ApprovalTicket>;`), m);
    }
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
  const withRoles = (roles: unknown) => mutate((p) => (p.manifest.actions[0].roles = roles));

  test("an action may be limited to some roles", () => assert.deepEqual(validateBundle(withRoles(["owner", "marketer"])).errors, []));
  test("the list must include owner", () => expectOnly(withRoles(["marketer", "staff"]), "manifest.action-roles", { path: "/actions/0/roles" }));
  test("only the three roles", () => expectOnly(withRoles(["owner", "admin"]), "schema.enum", { path: "/actions/0/roles/1" }));

  const upgrade = (from: unknown, to: unknown) =>
    validateUpgrade(
      withRoles(from),
      mutate((p) => {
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
  const withReadScopes = (readScopes: unknown) => mutate((p) => (p.manifest.events.emits[0].readScopes = readScopes));

  test("an emitter may declare them", () => assert.deepEqual(validateBundle(withReadScopes(["crm.contacts.read"])).errors, []));
  test("only the CRM read scopes", () => expectOnly(withReadScopes(["crm.contacts.write"]), "schema.enum", { path: "/events/emits/0/readScopes/0" }));

  test("missingEventScopes: what a subscriber of any version lacks; a write scope counts for its read", () => {
    const emitter = { name: "em", version: "1.0.0", scopes: [], actions: [], events: { emits: [{ type: "em.ping", readScopes: ["crm.contacts.read"] }, { type: "em.open" }] } };
    const sub = (scopes: string[]) => ({ name: "sub", version: "1.0.0", scopes: ["events.subscribe", ...scopes], actions: [], events: { subscribes: ["em.ping", "em.open"] } });
    assert.deepEqual(missingEventScopes(sub([]), [emitter]), [{ type: "em.ping", missing: ["crm.contacts.read"] }]);
    assert.deepEqual(missingEventScopes(sub(["crm.contacts.read"]), [emitter]), []);
    assert.deepEqual(missingEventScopes(sub(["crm.contacts.write"]), [emitter]), []);
    assert.deepEqual(missingEventScopes(sub([]), []), [], "an emitter that is not installed declares nothing");
  });

  describe("an upgrade that drops or loosens readScopes (issue #177)", () => {
    const installed = mutate((p) => {
      p.manifest.version = "1.2.0";
      p.manifest.events.emits[0].readScopes = ["crm.contacts.read", "crm.timeline.read"];
    });
    const upgraded = (readScopes: string[] | undefined) =>
      validateUpgrade(
        installed,
        mutate((p) => {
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
    test("listing fewer lists the event; the same does not", () => {
      assert.deepEqual(upgraded(["crm.contacts.read"]).loosenedEvents, [type]);
      assert.deepEqual(upgraded(["crm.contacts.read", "crm.timeline.read"]).loosenedEvents, []);
    });
  });
});

// Contract 0.4: contact fields declared by plugins (issue #168).
describe("contract 0.4: contactFields", () => {
  const FIELDS = [
    { name: "favColour", title: "Favourite colour", type: "text" },
    { name: "tier", title: "Membership", type: "choice", options: ["silver", "gold"] },
  ];
  const withFields = (fields: unknown, o: { scope?: boolean } = {}) =>
    mutate((p) => {
      if (o.scope !== false) p.manifest.scopes.push("crm.fields.write");
      if (fields !== undefined) p.manifest.contactFields = fields;
    });

  test("a bundle may declare contact fields with crm.fields.write", () => assert.deepEqual(validateBundle(withFields(FIELDS)).errors, []));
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
    expectOnly(withFields([{ ...FIELDS[0], name: "fav-colour" }]), "schema.pattern", { path: "/contactFields/0/name" });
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
    assert.deepEqual(r.changedFields, ["favColour", "visits"]);
    assert.deepEqual(r.removedFields, ["tier"]);
    assert.equal(r.needsConsent, true);
    const removedOnly = up(FIELDS, [FIELDS[0]]);
    assert.deepEqual([removedOnly.changedFields, removedOnly.removedFields, removedOnly.needsConsent], [[], ["tier"], false]);
    const reordered = up(FIELDS, [{ type: "text", title: "Favourite colour", name: "favColour" }, FIELDS[1]]);
    assert.deepEqual([reordered.changedFields, reordered.needsConsent], [[], false], "key order is no change");
  });
});

// Contract 0.5: the store (docs/store.md section 5) and the View component.
describe("store and View", () => {
  const STORE = { kinds: [{ name: "shade", title: "Shade", plural: "Shades", fields: [{ name: "hex", title: "Colour", type: "text" }] }] };
  const withStore = (store: unknown, o: { scope?: boolean } = {}) =>
    mutate((p) => {
      p.manifest.scopes = p.manifest.scopes.filter((s: string) => s !== "store.write");
      if (o.scope !== false) p.manifest.scopes.push("store.write");
      if (store !== undefined) p.manifest.store = store;
    });
  test("a bundle may declare kinds with store.write", () => assert.deepEqual(validateBundle(withStore(STORE)).errors, []));
  test("store needs store.write", () => expectOnly(withStore(STORE, { scope: false }), "manifest.scope-missing", { path: "/store" }));
  test("a link field points at a kind by its own or full name", () => {
    const link = (to: string) => withStore({ kinds: [{ ...STORE.kinds[0], fields: [{ name: "l", title: "L", type: "link", to }] }] });
    assert.deepEqual(validateBundle(link("shade")).errors, []);
    // Issue #349: another plugin's kind is listed in uses.
    const other = link("other.thing");
    expectOnly(other, "manifest.uses", { path: "/store/kinds/0/fields/0/to" });
    other["manifest.json"] = JSON.stringify({ ...JSON.parse(other["manifest.json"]), uses: [{ plugin: "other", kinds: ["other.thing"] }] });
    assert.deepEqual(validateBundle(other).errors, []);
    expectOnly(link("nothing"), "manifest.store", { path: "/store/kinds/0/fields/0/to" });
  });
  test("a View needs a query source", () => {
    const withView = (source: string) => mutate((p) => p.ui.pages[0].components.push({ type: "View", id: "editor", title: "Editor", source }));
    assert.deepEqual(validateBundle(withView("listVisits")).errors, []);
    expectOnly(withView("checkIn"), "ui.action-kind", { path: "/pages/0/components/3/source" });
  });
});

// Issue #467: ui.json's top-level components list, shown only where a kind
// or an approval names them, never as a page.
describe("ui.json components list (issue #467)", () => {
  const KIND = { name: "shade", title: "Shade", plural: "Shades", fields: [{ name: "hex", title: "Colour", type: "text" }], stats: ["shades"], detail: { view: "shade-view" }, list: { empty: "shade-empty" } };
  const STAT = { type: "StatCard", id: "shades", label: "Shades", source: "visitStats", field: "today", format: "number" };
  const VIEW = (id: string) => ({ type: "View", id, title: "Shade", source: "listVisits" });
  const listed = (components: unknown[], kind: Record<string, unknown> = KIND, change?: (p: Parts) => void) =>
    mutate((p) => {
      if (!p.manifest.scopes.includes("store.write")) p.manifest.scopes.push("store.write");
      p.manifest.store = { kinds: [kind] };
      p.ui.components = components;
      change?.(p);
    });
  const ALL = [STAT, VIEW("shade-view"), VIEW("shade-empty")];

  test("StatCards and Views a kind names may sit in the list, and resolve as a page's do", () => {
    const b = listed(ALL);
    assert.deepEqual(validateBundle(b).errors, []);
    assert.deepEqual(uiComponents(JSON.parse(b["ui.json"])).slice(-3).map((c) => c.id), ["shades", "shade-view", "shade-empty"]);
  });
  test("an approval's samples View may sit in the list", () => {
    const ex = readPluginBundle(EXAMPLE_DIR);
    assert.deepEqual(validateBundle(ex).errors, []);
  });
  test("a plugin with nothing to configure ships no pages", () => assert.deepEqual(validateBundle(listed(ALL, KIND, (p) => (p.ui.pages = []))).errors, []));
  test("the list is optional: a bundle without it is unchanged", () => assert.deepEqual(validateBundle(example()).errors, []));
  test("a listed component nothing names is refused", () => {
    expectOnly(listed([...ALL, { ...STAT, id: "spare" }]), "ui.component-unnamed", { file: "ui.json", path: "/components/3/id" });
    expectOnly(listed([...ALL, VIEW("spare")]), "ui.component-unnamed", { path: "/components/3/id" });
    // A View named only as a StatCard is not named as a View.
    const wrong = validateBundle(listed([STAT, VIEW("shade-view"), VIEW("shade-empty"), VIEW("other")], { ...KIND, stats: ["shades", "other"] })).errors.map((e) => [e.code, e.path]);
    assert.deepEqual(wrong, [["ui.component-unnamed", "/components/3/id"], ["manifest.store", "/store/kinds/0/stats/1"]]);
  });
  test("ids are unique across the pages and the list", () => expectOnly(listed([{ ...STAT, id: "today" }], { ...KIND, stats: ["today"], detail: undefined, list: undefined }), "ui.duplicate-id", { path: "/components/0/id" }));
  test("a listed component's source is checked as a page's", () => {
    expectOnly(listed([{ ...STAT, source: "revenue" }, VIEW("shade-view"), VIEW("shade-empty")]), "ui.action-unknown", { path: "/components/0/source" });
    expectOnly(listed([STAT, { ...VIEW("shade-view"), source: "checkIn" }, VIEW("shade-empty")]), "ui.action-kind", { path: "/components/1/source" });
  });
  test("only StatCards and Views, at least one", () => {
    expectOnly(listed([...ALL, { type: "Summary", id: "facts", source: "visitStats", items: [{ field: "today", label: "Today" }] }]), "schema.oneOf", { path: "/components/3/type" });
    expectOnly(listed([], { ...KIND, stats: undefined, detail: undefined, list: undefined }), "schema.minItems", { path: "/components" });
  });
  test("a listed StatCard with home: true is a Home card, counted with the pages'", () => {
    assert.deepEqual(validateBundle(listed([{ ...STAT, home: true }, VIEW("shade-view"), VIEW("shade-empty")])).errors, []);
    const stats = [1, 2, 3, 4].map((n) => ({ ...STAT, id: `s${n}`, home: true }));
    expectOnly(
      listed([...stats, VIEW("shade-view"), VIEW("shade-empty")], { ...KIND, stats: stats.map((c) => c.id) }, (p) => (p.ui.pages[0].components[0].home = true)),
      "ui.home-cards",
      { path: "/components/3/home" },
    );
  });
  test("listed components are the kind's own places: no page warning, and a View counts for the theme check", () => {
    const b = listed(ALL, KIND, (p) => worker(p, 'const shadeColour = "color: #ff0000";'));
    assert.deepEqual(validateBundle(b).warnings.map((w) => w.code), ["view.fixed-styles"]);
  });
  test("uiComponents reads odd shapes without throwing", () => {
    assert.deepEqual(uiComponents(undefined), []);
    assert.deepEqual(uiComponents({ pages: "x", components: [1, null, { id: "a" }] }), [{ id: "a" }]);
  });
});

// Issue #260: Summary, Section, Form field groups and a kind's detail layout,
// added to 0.7 without a new version, and the warning for long flat lists.
describe("summary first (issue #260)", () => {
  const section = (components: unknown[]) => ({ type: "Section", id: "more", title: "More", summary: "Past visits", components });
  test("Summary and Section are valid, and a Section's components are checked as the page's own", () => {
    const ok = mutate((p) => p.ui.pages[1].components.push({ type: "Summary", id: "facts", source: "visitStats", items: [{ field: "today", label: "Today" }] }, section([{ type: "DataTable", id: "old", source: "listVisits", columns: [{ field: "name", label: "Name" }] }])));
    assert.deepEqual(validateBundle(ok).errors, []);
    expectOnly(mutate((p) => p.ui.pages[1].components.push(section([{ type: "DataTable", id: "old", source: "nope", columns: [{ field: "name", label: "Name" }] }]))), "ui.action-unknown", { path: "/pages/1/components/2/components/0/source" });
    expectOnly(mutate((p) => p.ui.pages[1].components.push(section([{ type: "DataTable", id: "visits", source: "listVisits", columns: [{ field: "name", label: "Name" }] }]))), "ui.duplicate-id", { path: "/pages/1/components/2/components/0/id" });
    expectOnly(mutate((p) => p.ui.pages[1].components.push({ type: "Summary", id: "facts", source: "checkIn", items: [{ field: "x", label: "X" }] })), "ui.action-kind", { path: "/pages/1/components/2/source" });
    // No Section in a Section, and at most 5 facts.
    assert.ok(validateBundle(mutate((p) => p.ui.pages[1].components.push(section([section([{ type: "View", id: "v", title: "V", source: "listVisits" }])])))).errors.some((e) => e.code.startsWith("schema.")));
    const six = Array.from({ length: 6 }, (_, i) => ({ field: `f${i}`, label: "F" }));
    assert.ok(validateBundle(mutate((p) => p.ui.pages[1].components.push({ type: "Summary", id: "facts", source: "visitStats", items: six }))).errors.some((e) => e.code === "schema.maxItems"));
  });

  test("a Form's groups name its own fields, each once", () => {
    const groups = (g: unknown) => mutate((p) => (p.ui.pages[0].components[1].groups = g));
    assert.deepEqual(validateBundle(groups([{ title: "Contact", fields: ["phone", "email"], open: false }])).errors, []);
    expectOnly(groups([{ title: "Contact", fields: ["fax"] }]), "ui.form-group", { path: "/pages/0/components/1/groups/0/fields/0" });
    expectOnly(groups([{ title: "A", fields: ["phone"] }, { title: "B", fields: ["phone"] }]), "ui.form-group", { path: "/pages/0/components/1/groups/1/fields/0" });
    // A field the action requires is marked required, so its group opens.
    expectOnly(mutate((p) => { p.ui.pages[0].components[1].fields[1].required = false; p.ui.pages[0].components[1].groups = [{ title: "Contact", fields: ["phone"] }]; }), "ui.form-group", { path: "/pages/0/components/1/groups/0/fields/0" });
  });

  test("a kind's detail layout names its own fields, each once", () => {
    const detail = (d: unknown) => mutate((p) => (p.manifest.store.kinds[0].detail = d));
    const names = JSON.parse(example()["manifest.json"]).store.kinds[0].fields.map((x: { name: string }) => x.name);
    assert.deepEqual(validateBundle(detail({ summary: [names[0]], groups: [{ title: "Rest", fields: names.slice(1), open: false }] })).errors, []);
    expectOnly(detail({ summary: ["nope"] }), "manifest.store", { path: "/store/kinds/0/detail/summary/0" });
    // Layout only: a detail added in an update needs no consent again.
    const files = example();
    const next = detail({ summary: [names[0]] });
    const m = JSON.parse(next["manifest.json"]);
    m.version = "9.0.0";
    const r = validateUpgrade(files, { ...next, "manifest.json": JSON.stringify(m) });
    assert.equal(r.changedStore, false);
    assert.equal(r.needsConsent, false);
    expectOnly(detail({ summary: [names[0]], groups: [{ title: "Again", fields: [names[0]] }] }), "manifest.store", { path: "/store/kinds/0/detail/groups/0/fields/0" });
  });

  test("long flat lists of fields are warned about, never refused", () => {
    assert.deepEqual(layoutWarnings(example()), [], "the fixtures lead with few fields");
    // It runs on bundles not yet validated: odd shapes give no warning, never an error.
    for (const ui of ['{"pages":[{"components":[null, 3, {"type":"Section","components":[null]}]}]}', '{"pages":[null]}', "not json"]) assert.deepEqual(layoutWarnings({ "ui.json": ui, "manifest.json": '{"store":{"kinds":[null,{"fields":[null]}]}}' }), []);
    assert.deepEqual(layoutWarnings(readPluginBundle(EXAMPLE_DIR)), []);
    const extra = Array.from({ length: MAX_UNGROUPED_FIELDS - 4 }, (_, i) => `note${i}`);
    const long = (groups?: unknown) =>
      mutate((p) => {
        const a = p.manifest.actions.find((x: { name: string }) => x.name === "checkIn");
        for (const n of extra) a.inputSchema.properties[n] = { type: "string", maxLength: 40 };
        p.ui.pages[0].components[1].fields.push(...extra.map((n) => ({ name: n, label: n, input: "text" })));
        if (groups) p.ui.pages[0].components[1].groups = groups;
      });
    assert.deepEqual(validateBundle(long()).errors, [], "valid");
    assert.deepEqual(layoutWarnings(long()), [`The form "check-in" on the page "front-desk" shows ${MAX_UNGROUPED_FIELDS + 1} fields with no grouping. Lead with what matters and put the rest in groups (Form groups).`]);
    assert.deepEqual(layoutWarnings(long([{ title: "Notes", fields: extra, open: false }])), []);
    const fields = Array.from({ length: MAX_UNGROUPED_FIELDS + 1 }, (_, i) => ({ name: `f${i}`, title: "F", type: "text" }));
    const kind = (detail?: unknown) => mutate((p) => (p.manifest.store.kinds[0] = { name: "wide", title: "Wide", plural: "Wides", fields, ...(detail ? { detail } : {}) }));
    assert.match(layoutWarnings(kind()).join(" "), /The kind "wide" shows 7 fields on one screen with no grouping/);
    assert.deepEqual(layoutWarnings(kind({ summary: ["f0"], groups: [{ title: "Rest", fields: fields.slice(1).map((x) => x.name) }] })), []);
  });
});

// Issue #270: an optional icon.svg or icon.png (base64) in the bundle.
describe("plugin icon (issue #270)", () => {
  const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><defs><linearGradient id="g"><stop offset="0" stop-color="#2a6"/></linearGradient></defs><rect width="48" height="48" rx="8" fill="url(#g)"/><circle cx="24" cy="24" r="10" fill="#fff"/></svg>`;
  const withSvg = (svg: string) => mutate((p) => (p.files["icon.svg"] = svg));

  test("a drawing of shapes is accepted, and so is a PNG of at least 256 x 256", () => {
    assert.deepEqual(validateBundle(withSvg(SVG)).errors, []);
    assert.deepEqual(validateBundle(withSvg(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- an icon -->\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><title>Notes</title><path id="p" d="M0 0h48v48z"/><use xlink:href="#p"/></svg>`)).errors, []);
    assert.deepEqual(validateBundle(mutate((p) => (p.files["icon.png"] = pngBase64(256, 256)))).errors, []);
  });

  test("an SVG with a script is refused, in any case or namespace", () => {
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), "icon.unsafe", { file: "icon.svg" });
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><SCRIPT>alert(1)</SCRIPT></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg:svg>`), "icon.unsafe");
  });

  test("event attributes, foreignObject, style and other elements are refused", () => {
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect ONCLICK="x()"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:red}</style></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:red"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><a href="#x"><rect/></a></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>`), "icon.unsafe");
  });

  test("an SVG with an external reference is refused", () => {
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/a.png"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://example.com/a.svg#x"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><use href="a.svg#x"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><use href="&#x68;ttps://example.com/"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><use href="&#35;ok&bad;"/></svg>`), "icon.invalid");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://example.com/x.svg#g)"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="URL( 'https://example.com/x' )"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<?xml-stylesheet href="https://example.com/s.css"?><svg xmlns="http://www.w3.org/2000/svg"/>`), "icon.unsafe");
    expectOnly(withSvg(`<!DOCTYPE svg [<!ENTITY x SYSTEM "https://example.com/">]><svg xmlns="http://www.w3.org/2000/svg"/>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="https://example.com/ns"/>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="\\75rl(https://example.com/a.svg#g)"/></svg>`), "icon.unsafe");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect mask="image-set('https://example.com/m.png' 1x)"/></svg>`), "icon.unsafe");
    assert.deepEqual(validateBundle(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><g transform="translate(2 2) rotate(45)"><rect fill="rgb(10, 20, 30)"/></g></svg>`)).errors, [], "transforms and colours");
  });

  test("a file that is not an SVG, or too large, is refused", () => {
    expectOnly(withSvg("<html><body/></html>"), "icon.invalid");
    expectOnly(withSvg("just text"), "icon.invalid");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill=red/></svg>`), "icon.invalid");
    expectOnly(withSvg(`<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(MAX_ICON_SVG_BYTES)}--></svg>`), "icon.too-large");
  });

  test("a long attribute value is checked in linear time, and over 8 KiB is refused", () => {
    const dashes = (n: number) => "-".repeat(n);
    const big = `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="${dashes(MAX_ICON_SVG_BYTES - 100)}"/></svg>`;
    // Under the cap, many values at the limit: the function scan runs on each.
    const many = `<svg xmlns="http://www.w3.org/2000/svg">${Array.from({ length: 7 }, () => `<rect fill="${dashes(MAX_ICON_ATTRIBUTE_CHARS)}"/>`).join("")}</svg>`;
    for (const svg of [big, many]) {
      const t = performance.now();
      svgProblems(svg);
      assert.ok(performance.now() - t < 100, `took ${performance.now() - t} ms`);
    }
    expectOnly(withSvg(big), "icon.too-large");
    assert.equal(svgProblems(many).length, 0, "a value at the limit is accepted");
  });

  test("a PNG under 256 x 256, over the cap, not a PNG, or next to an SVG is refused", () => {
    expectOnly(mutate((p) => (p.files["icon.png"] = pngBase64(128, 128))), "icon.too-small", { file: "icon.png" });
    expectOnly(mutate((p) => (p.files["icon.png"] = pngBase64(512, 200))), "icon.too-small");
    expectOnly(mutate((p) => (p.files["icon.png"] = pngBase64(MAX_ICON_PNG_SIDE + 1, 512))), "icon.too-large");
    assert.deepEqual(validateBundle(mutate((p) => (p.files["icon.png"] = pngBase64(MAX_ICON_PNG_SIDE, MAX_ICON_PNG_SIDE)))).errors, []);
    expectOnly(mutate((p) => (p.files["icon.png"] = pngBase64(512, 512, MAX_ICON_PNG_BYTES))), "icon.too-large");
    expectOnly(mutate((p) => (p.files["icon.png"] = Buffer.from("GIF89a, not a PNG at all, with some padding").toString("base64"))), "icon.invalid");
    expectOnly(mutate((p) => (p.files["icon.png"] = "not base64!")), "icon.invalid");
    expectOnly(mutate((p) => ((p.files["icon.png"] = pngBase64(256, 256)), (p.files["icon.svg"] = SVG))), "icon.both");
  });

  test("other image files stay unknown", () => {
    expectOnly(mutate((p) => (p.files["icon.jpg"] = "x")), "bundle.unknown-file");
    expectOnly(mutate((p) => (p.files["img/icon.svg"] = SVG)), "bundle.unknown-file");
  });

  test("a new or changed icon needs no new consent", () => {
    const r = validateUpgrade(example(), mutate((p) => ((p.manifest.version = "9.0.0"), (p.files["icon.svg"] = SVG))));
    assert.equal(r.ok, true, show(r.errors));
    assert.equal(r.needsConsent, false);
  });

  test("docs/contract.md names the icon files and the caps", () => {
    const doc = read("docs/contract.md");
    assert.match(doc, /icon\.svg[\s\S]*icon\.png/);
    assert.ok(doc.includes(`${MIN_ICON_PNG_SIDE} x ${MIN_ICON_PNG_SIDE}`), "the PNG minimum");
    assert.ok(doc.includes(`${MAX_ICON_SVG_BYTES / 1024} KiB`) && doc.includes(`${MAX_ICON_PNG_BYTES / 1024} KiB`), "the caps");
  });
});

// Issue #287: a page manages the plugin itself; what the plugin keeps for
// the user is a kind, shown on the kind's own screens.
describe("pages manage the plugin (issue #287)", () => {
  const warned = (b: Bundle) => validateBundle(b).warnings.filter((w) => w.code.startsWith("ui.page-")).map((w) => `${w.code}: ${w.message}`);
  const intoAction = (p: Parts, head: string, line: string) => (p.files["worker.ts"] = p.files["worker.ts"].replace(head, `${head}\n      ${line}`));
  const CHECK_IN = "async checkIn(input: CheckIn, ctx: Ctx) {";
  const STATS = "visitStats(_input: {}, ctx: Ctx) {";

  test("a page with a menu is a screen of its own; the app's own names, and a page that is also in Settings, are refused", () => {
    for (const section of ["Marketing", "Contacts", "Media", "Something new"]) assert.deepEqual(validateBundle(mutate((p) => (p.ui.pages[1].menu = { section, order: 1 }))).errors, [], section);
    for (const section of ["Settings", "home", "Approvals"]) expectOnly(mutate((p) => (p.ui.pages[1].menu = { section })), "ui.page-menu", { file: "ui.json" });
    expectOnly(mutate((p) => ((p.ui.pages[1].menu = { section: "Marketing" }), (p.ui.pages[1].settings = true))), "ui.page-menu", { file: "ui.json" });
  });

  test("under Contacts and Media, a plugin's entry may not have the name of one of the app's own", () => {
    for (const [section, title] of [["Contacts", "Suppressed"], ["contacts", "All  contacts"], ["Media", "All files"], ["Media", "\uff2dedia"]]) expectOnly(mutate((p) => Object.assign(p.ui.pages[1], { title, menu: { section } })), "ui.page-menu", { file: "ui.json" });
    for (const [section, title] of [["Marketing", "Suppressed"], ["Contacts", "Segments"]]) assert.deepEqual(validateBundle(mutate((p) => Object.assign(p.ui.pages[1], { title, menu: { section } }))).errors, [], title);
  });

  test("a settings page is valid; settings is a boolean", () => {
    assert.deepEqual(validateBundle(mutate((p) => (p.ui.pages[1].settings = true))).errors, []);
    expectOnly(mutate((p) => (p.ui.pages[1].settings = "yes")), "schema.type", { path: "/pages/1/settings" });
  });

  test("a page Form whose action saves one of the plugin's kinds is a warning, also through a helper and with a kind that is not a literal", () => {
    const helper = mutate((p) => {
      intoAction(p, CHECK_IN, "await keep(ctx);");
      worker(p, `function keep(ctx: any) { return ctx.env.STORE.save("event-checkin.thanks", { data: {} }); }`);
    });
    assert.deepEqual(validateBundle(helper).errors, []);
    assert.deepEqual(warned(helper), [`ui.page-form-kind: The Form "check-in" on the page "front-desk" saves the kind "thanks" through checkIn. Edit this in the kind's detail screen; use a detail action with input.`]);
    // The fixture's prepare() saves with a template literal.
    const template = mutate((p) => intoAction(p, CHECK_IN, "await prepare(ctx, input.name, 'thanks', 'x');"));
    assert.deepEqual(warned(template), [`ui.page-form-kind: The Form "check-in" on the page "front-desk" saves one of this plugin's kinds through checkIn. Edit this in the kind's detail screen; use a detail action with input.`]);
  });

  test("a page component whose source reads the plugin's own kinds is a warning", () => {
    const reads = (p: Parts) => intoAction(p, STATS, "void ctx.env.STORE.list('event-checkin.reminder');");
    assert.deepEqual(warned(mutate(reads)), [`ui.page-reads-kind: The StatCard "today" on the page "front-desk" shows the kind "reminder" through visitStats. What a plugin keeps for the user is shown on the kind's own screens (its list, board or cards, and its detail); a page manages the plugin itself.`]);
    // The same card on Home is the kind's own place.
    assert.deepEqual(warned(mutate((p) => (reads(p), (p.ui.pages[0].components[0].home = true)))), []);
    // A handler with a return type that holds braces, and a helper that is
    // an arrow with an expression body, are read too.
    const typed = mutate((p) => {
      p.files["worker.ts"] = p.files["worker.ts"].replace(STATS, "visitStats(_input: {}, ctx: Ctx): Promise<{ today: number }> | { today: number } {\n      void reminders(ctx);");
      worker(p, "const reminders = async (ctx: any): Promise<unknown> => ctx.env.STORE.get(`event-checkin.reminder`, 'r-1');");
    });
    assert.deepEqual(validateBundle(typed).errors, []);
    assert.deepEqual(warned(typed).map((w) => w.split(":")[0]), ["ui.page-reads-kind"]);
    // Another plugin's kind is not this plugin's data.
    assert.deepEqual(warned(mutate((p) => intoAction(p, STATS, "void ctx.env.STORE.list('other.reminder');"))), []);
  });

  // Issue #455: a kind held in a module-level constant is seen too, for a
  // StatCard and a View alike; a name declared twice is not trusted.
  test("a StatCard or a View that reads the plugin's own kind through a module-level constant is a warning", () => {
    const viaConst = (p: Parts) => {
      worker(p, `const REMINDERS = "event-checkin.reminder";`);
      intoAction(p, STATS, "void ctx.env.STORE.list(REMINDERS, { limit: 10 });");
    };
    assert.deepEqual(warned(mutate(viaConst)), [`ui.page-reads-kind: The StatCard "today" on the page "front-desk" shows the kind "reminder" through visitStats. What a plugin keeps for the user is shown on the kind's own screens (its list, board or cards, and its detail); a page manages the plugin itself.`]);
    const view = mutate((p) => {
      viaConst(p);
      p.ui.pages[0].components = [{ type: "View", id: "board", title: "Board", source: "visitStats" }];
    });
    assert.deepEqual(validateBundle(view).errors, []);
    assert.deepEqual(warned(view), [`ui.page-reads-kind: The View "board" on the page "front-desk" shows the kind "reminder" through visitStats. What a plugin keeps for the user is shown on the kind's own screens (its list, board or cards, and its detail); a page manages the plugin itself.`]);
    // Declared again inside a function, or held in a let, or another
    // plugin's kind: not seen as this plugin's kind.
    assert.deepEqual(warned(mutate((p) => (viaConst(p), worker(p, `function shadow() { const REMINDERS = "x"; return REMINDERS; }`)))), []);
    assert.deepEqual(warned(mutate((p) => (worker(p, `let REMINDERS = "event-checkin.reminder";`), intoAction(p, STATS, "void ctx.env.STORE.list(REMINDERS);")))), []);
    assert.deepEqual(warned(mutate((p) => (worker(p, `const REMINDERS = "other.reminder";`), intoAction(p, STATS, "void ctx.env.STORE.list(REMINDERS);")))), []);
    // A constant inside a function is not module-level.
    assert.deepEqual(warned(mutate((p) => intoAction(p, STATS, `const REMINDERS = "event-checkin.reminder"; void ctx.env.STORE.list(REMINDERS);`))), []);
  });

  // Issue #455: a component a kind or its approval names is the kind's own
  // place, whatever its type, as a slot View is; one nothing names still warns.
  test("a StatCard a kind names in its stats is not counted; the same card on the page that no kind names is", () => {
    const reads = (p: Parts) => intoAction(p, STATS, "void ctx.env.STORE.list('event-checkin.reminder');");
    const named = mutate((p) => {
      reads(p);
      p.manifest.store.kinds[0].stats = ["today"];
    });
    assert.deepEqual(validateBundle(named).errors, []);
    assert.deepEqual(warned(named), []);
    const another = mutate((p) => {
      reads(p);
      p.manifest.store.kinds[0].stats = ["today"];
      p.ui.pages[0].components.push({ type: "StatCard", id: "today-again", label: "Visitors today", source: "visitStats", field: "today", format: "number" });
    });
    assert.deepEqual(validateBundle(another).errors, []);
    assert.deepEqual(warned(another), [`ui.page-reads-kind: The StatCard "today-again" on the page "front-desk" shows the kind "reminder" through visitStats. What a plugin keeps for the user is shown on the kind's own screens (its list, board or cards, and its detail); a page manages the plugin itself.`]);
  });

  test("no warning for a settings page that only calls the plugin's own non-store actions, beside actions that do use the store", () => {
    const b = mutate((p) =>
      p.ui.pages.push({
        id: "setup",
        title: "Setup",
        settings: true,
        components: [
          { type: "StatCard", id: "setup-today", label: "Visitors today", source: "visitStats", field: "today", format: "number" },
          { type: "Form", id: "move", action: "setVisitStatus", fields: [{ name: "id", label: "Visit", input: "number", required: true }, { name: "to", label: "To", input: "select", required: true, options: [{ value: "done", label: "Done" }] }] },
        ],
      }),
    );
    assert.deepEqual(validateBundle(b).errors, []);
    assert.match(b["worker.ts"], /STORE\.save/, "the same worker saves kinds elsewhere");
    assert.deepEqual(validateBundle(b).warnings, []);
  });

  test("the contract's example passes: its View is its kind's samples View, in the components list (issue #467), and would warn on a page otherwise", () => {
    const ex = readPluginBundle(EXAMPLE_DIR);
    assert.deepEqual(validateBundle(ex).errors, []);
    assert.deepEqual(validateBundle(ex).warnings, []);
    const ui = JSON.parse(ex["ui.json"]);
    assert.deepEqual(ui.pages, [], "the example has nothing to configure, so no pages");
    assert.deepEqual(ui.components.map((c: { id: string }) => c.id), ["samples"]);
    const m = JSON.parse(ex["manifest.json"]);
    for (const k of m.store.kinds) {
      if (k.detail) delete k.detail.view;
      if (k.approval?.card) delete k.approval.card.samples;
    }
    // Named by nothing, the listed View is refused...
    const bare = { ...ex, "manifest.json": JSON.stringify(m) };
    assert.deepEqual(validateBundle(bare).errors.map((e) => [e.code, e.path]), [["ui.component-unnamed", "/components/0/id"]]);
    // ...and on a page, it is a page that shows the kind.
    const onPage = { ...bare, "ui.json": JSON.stringify({ contractVersion: ui.contractVersion, pages: [{ id: "note-samples", title: "Samples", components: ui.components }] }) };
    assert.deepEqual(validateBundle(onPage).errors, []);
    assert.deepEqual(validateBundle(onPage).warnings.map((w) => w.code), ["ui.page-reads-kind"]);
  });

  test("the check stays linear on hostile worker.ts text (issue #287 review)", () => {
    const timed = (extra: string, where: "end" | "handler" = "end") => {
      const b = mutate((p) => (where === "end" ? worker(p, extra) : intoAction(p, CHECK_IN, extra)));
      const t = performance.now();
      const r = validateBundle(b);
      return { ms: performance.now() - t, r };
    };
    const cases: [string, string, "end" | "handler"][] = [
      ["an 80 KB unterminated string of escaped quotes", `const s = "${'\\"'.repeat(40_000)}`, "end"],
      ['"go(" 20,000 times', "go(".repeat(20_000), "end"],
      ["a handler with 40 KB of a( calls", "a(".repeat(20_000), "handler"],
      ["a handler with 40 KB of a(); calls", "a();".repeat(10_000), "handler"],
    ];
    for (const [name, extra, where] of cases) {
      const { ms } = timed(extra, where);
      assert.ok(ms < 500, `${name}: ${ms.toFixed(0)} ms`);
    }
    // Functions nested inside each other would cost more than the budget:
    // the check stops and says so, and the bundle is still judged as usual.
    const depth = 3000;
    const nested = Array.from({ length: depth }, (_, i) => `function f${i}() { f${i + 1}();`).join("\n") + "}".repeat(depth);
    const { ms, r } = timed(`${nested}\nasync function deep(ctx: any) { f0(); }`, "end");
    assert.ok(ms < 500, `nested: ${ms.toFixed(0)} ms`);
    const deep = mutate((p) => {
      worker(p, nested);
      intoAction(p, CHECK_IN, "f0();");
    });
    const t = performance.now();
    const skipped = validateBundle(deep);
    assert.ok(performance.now() - t < 500, "nested from a handler");
    assert.deepEqual(skipped.warnings.map((w) => w.code), ["ui.page-check-skipped"]);
    assert.equal(skipped.warnings[0].message, PAGE_CHECK_SKIPPED);
    assert.deepEqual(r.warnings, []);
  });

  test("a bundle refused as too large is not read for the page warnings", () => {
    const b = mutate((p) => {
      intoAction(p, CHECK_IN, "await ctx.env.STORE.save('event-checkin.thanks', { data: {} });");
      worker(p, `// ${"x".repeat(1024 * 1024)}`);
    });
    const r = validateBundle(b);
    assert.ok(r.errors.some((e) => e.code === "bundle.too-large"));
    assert.deepEqual(r.warnings, []);
  });

  test("odd shapes give no warning, never a throw", () => {
    for (const ui of ['{"pages":[{"components":[null, 3, {"type":"Form","action":"x"}]}]}', '{"pages":[null]}', "not json"]) {
      assert.deepEqual(validateBundle({ "ui.json": ui, "manifest.json": '{"name":"x","store":{"kinds":[null,{}]}}', "worker.ts": "export default { actions: { x() { STORE.save(" }).warnings, []);
    }
  });
});

describe("plugin dependencies: uses (issue #349)", () => {
  const subscribe = (p: Parts, ...types: string[]) => {
    p.manifest.scopes.push("events.subscribe");
    p.manifest.events.subscribes = types;
  };

  test("a bundle with no reference to another plugin needs no uses", () => {
    assert.deepEqual(validateBundle(example()).errors, []);
    assert.deepEqual(crossPluginRefs(JSON.parse(example()["manifest.json"]), example()["worker.ts"]), []);
  });

  test("another plugin's event in events.subscribes must be listed", () => {
    expectOnly(mutate((p) => subscribe(p, "booking.confirmed")), "manifest.uses", { path: "/events/subscribes/0" });
    assert.deepEqual(validateBundle(mutate((p) => { subscribe(p, "booking.confirmed"); p.manifest.uses = [{ plugin: "booking", events: ["booking.confirmed"] }]; })).errors, []);
    // A listed plugin without that event is not enough.
    expectOnly(mutate((p) => { subscribe(p, "booking.confirmed"); p.manifest.uses = [{ plugin: "booking", events: ["booking.cancelled"] }]; }), "manifest.uses", { path: "/events/subscribes/0" });
  });

  test("core events and the plugin's own names are not references", () => {
    assert.deepEqual(validateBundle(mutate((p) => { p.manifest.scopes.push("crm.contacts.read"); subscribe(p, "crm.contact.deleted", "event-checkin.checked_in"); })).errors, []);
    assert.deepEqual(validateBundle(mutate((p) => p.manifest.store.kinds[0].fields.push({ name: "other", title: "Other", type: "link", to: "event-checkin.reminder" }))).errors, []);
  });

  test("a link field, an action input and an experience naming another plugin's kind must be listed", () => {
    const at = JSON.parse(example()["manifest.json"]).store.kinds[0].fields.length;
    expectOnly(mutate((p) => p.manifest.store.kinds[0].fields.push({ name: "tpl", title: "Template", type: "link", to: "templates.template" })), "manifest.uses", { path: `/store/kinds/0/fields/${at}/to` });
    expectOnly(mutate((p) => (p.manifest.actions[0].input = [{ name: "tpl", title: "Template", type: "link", to: "templates.template" }]) && (p.manifest.actions[0].inputSchema.properties.tpl = { type: "string" })), "manifest.uses", { path: "/actions/0/input/0/to" });
    expectOnly(mutate((p) => { p.manifest.scopes.push("store.read"); p.manifest.experiences = [{ id: "board", title: "Board", mount: "kind.view", kind: "templates.template" }]; p.files["experiences/board.js"] = "opensignoff.ready();"; }), "manifest.uses", { path: "/experiences/0/kind" });
    const linked = mutate((p) => {
      p.manifest.store.kinds[0].fields.push({ name: "tpl", title: "Template", type: "link", to: "templates.template" });
      p.manifest.uses = [{ plugin: "templates", kinds: ["templates.template"], required: true }];
    });
    assert.deepEqual(validateBundle(linked).errors, []);
    const refs = crossPluginRefs(JSON.parse(linked["manifest.json"]));
    assert.deepEqual(refs.map((r) => [r.plugin, r.kind]), [["templates", "templates.template"]]);
  });

  test("a literal STORE.get or STORE.list of another plugin's kind in worker.ts must be listed", () => {
    const code = 'async function tpl(ctx: any, id: string) { return ctx.env.STORE.get("templates.template", id); }\n// STORE.list("segments.segment") in a comment is not a read\nconst s = "STORE.get(\\"campaigns.campaign\\")";';
    expectOnly(mutate((p) => worker(p, code)), "manifest.uses", { file: "worker.ts" });
    assert.deepEqual(validateBundle(mutate((p) => { worker(p, code); p.manifest.uses = [{ plugin: "templates", kinds: ["templates.template"] }]; })).errors, []);
    assert.deepEqual(storeKindLiterals("STORE.list('a-b.kind', {}); STORE.get(`own.x`, id); STORE.save(\"c.d\", {}); STORE.get(kind, id); STORE.get(\"xy.y\", id)"), ["a-b.kind", "own.x", "xy.y"]);
  });

  test("uses names other plugins, each once, with their own kinds and events", () => {
    expectOnly(mutate((p) => (p.manifest.uses = [{ plugin: "event-checkin" }])), "manifest.uses", { path: "/uses/0/plugin" });
    expectOnly(mutate((p) => (p.manifest.uses = [{ plugin: "crm" }])), "manifest.uses", { path: "/uses/0/plugin" });
    expectOnly(mutate((p) => (p.manifest.uses = [{ plugin: "templates" }, { plugin: "templates" }])), "manifest.uses", { path: "/uses/1/plugin" });
    expectOnly(mutate((p) => (p.manifest.uses = [{ plugin: "templates", kinds: ["segments.segment"] }])), "manifest.uses", { path: "/uses/0/kinds/0" });
    expectOnly(mutate((p) => (p.manifest.uses = [{ plugin: "templates", events: ["segments.changed"] }])), "manifest.uses", { path: "/uses/0/events/0" });
    // An entry listing nothing else (a plugin it works with) is fine.
    assert.deepEqual(validateBundle(mutate((p) => (p.manifest.uses = [{ plugin: "templates" }]))).errors, []);
  });

  test("the schema: at most 20 entries, closed objects", () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ plugin: `p${i}x` }));
    assert.ok(validateBundle(mutate((p) => (p.manifest.uses = many))).errors.some((e) => e.code === "schema.maxItems"));
    assert.ok(validateBundle(mutate((p) => (p.manifest.uses = [{ plugin: "templates", extra: true }]))).errors.some((e) => e.code === "schema.additionalProperties"));
    assert.ok(validateBundle(mutate((p) => (p.manifest.uses = [{ plugin: "templates", kinds: ["templates"] }]))).errors.some((e) => e.code.startsWith("schema.")));
  });

  test("an upgrade from an installed version without uses is checked on the new bundle only", () => {
    // The installed bundle refers to another plugin's event and predates
    // uses: it is not validated again, and the new version needs uses.
    const installed = mutate((p) => subscribe(p, "booking.confirmed"));
    const without = mutate((p) => { p.manifest.version = "1.4.0"; subscribe(p, "booking.confirmed"); });
    const withUses = mutate((p) => { p.manifest.version = "1.4.0"; subscribe(p, "booking.confirmed"); p.manifest.uses = [{ plugin: "booking", events: ["booking.confirmed"] }]; });
    assert.deepEqual(validateUpgrade(installed, withUses).errors, []);
    assert.deepEqual([...new Set(validateUpgrade(installed, without).errors.map((e) => e.code))], ["manifest.uses"]);
  });

  // A rollback restores an earlier version's code with a uses list from
  // usesCovering (worker/kernel/mcp-tools.ts rollbackBundle), so it is never
  // refused for uses.
  describe("a rollback to a version from before uses", () => {
    const code = 'async function tpl(ctx: any, id: string) { return ctx.env.STORE.get("templates.template", id); }';
    const old = mutate((p) => {
      subscribe(p, "booking.confirmed");
      worker(p, code);
    });
    const restored = (lists: Parameters<typeof usesCovering>[2]) => {
      const m = JSON.parse(old["manifest.json"]);
      return { ...old, "manifest.json": JSON.stringify({ ...m, uses: usesCovering(m, old["worker.ts"], lists) }) };
    };

    test("the old version, as it was, is refused for uses", () => {
      assert.ok(validateBundle(old).errors.some((e) => e.code === "manifest.uses"));
    });

    test("the installed version predates uses too: what the old code uses, optional", () => {
      const r = restored([undefined, undefined]);
      assert.deepEqual(validateBundle(r).errors, []);
      assert.deepEqual(JSON.parse(r["manifest.json"]).uses, [
        { plugin: "booking", required: false, events: ["booking.confirmed"] },
        { plugin: "templates", required: false, kinds: ["templates.template"] },
      ]);
    });

    test("the installed uses does not cover a kind the old code reads: the installed entry, with that kind added", () => {
      const installed = [{ plugin: "booking", events: ["booking.confirmed"], required: true }, { plugin: "templates", kinds: ["templates.folder"] }];
      const r = restored([undefined, installed]);
      assert.deepEqual(validateBundle(r).errors, []);
      assert.deepEqual(JSON.parse(r["manifest.json"]).uses, [
        { plugin: "booking", events: ["booking.confirmed"], required: true },
        { plugin: "templates", kinds: ["templates.folder", "templates.template"] },
      ]);
    });

    test("its own entries come first; itself and core names are dropped", () => {
      const r = restored([[{ plugin: "booking", required: false }], [{ plugin: "booking", required: true, events: ["booking.cancelled"] }, { plugin: "event-checkin" }, { plugin: "crm" }]]);
      assert.deepEqual(validateBundle(r).errors, []);
      assert.deepEqual(JSON.parse(r["manifest.json"]).uses, [
        { plugin: "booking", required: false, events: ["booking.cancelled", "booking.confirmed"] },
        { plugin: "templates", required: false, kinds: ["templates.template"] },
      ]);
    });
  });

  test("usesLosses names what an update takes from the plugins that use it", () => {
    const before = { name: "templates", version: "1.0.0", contractVersion: "0.7", scopes: [], actions: [], store: { kinds: [{ name: "template", title: "T", plural: "Ts", fields: [{ name: "subject", title: "S", type: "text" }, { name: "html", title: "H", type: "html" }] }, { name: "folder", title: "F", plural: "Fs", fields: [] }] }, events: { emits: [{ type: "templates.saved", description: "x" }] } } as any;
    const after = { ...before, version: "1.1.0", store: { kinds: [{ name: "template", title: "T", plural: "Ts", fields: [{ name: "subject", title: "S", type: "text" }, { name: "body", title: "B", type: "html" }] }] }, events: { emits: [] } } as any;
    const user = { name: "campaigns", uses: [{ plugin: "templates", kinds: ["templates.template", "templates.folder"], events: ["templates.saved"], required: true }] } as any;
    const bystander = { name: "forms", uses: [{ plugin: "segments" }] } as any;
    assert.deepEqual(usesLosses(before, after, [user, bystander]), [
      { plugin: "campaigns", required: true, kinds: ["templates.folder"], fields: [{ kind: "templates.template", field: "html" }], events: ["templates.saved"] },
    ]);
    assert.deepEqual(usesLosses(before, before, [user]), []);
  });
});
