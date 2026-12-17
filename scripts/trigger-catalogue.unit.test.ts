// Issue #308: the trigger catalogue, without a kernel. What the validator
// accepts as an item's trigger, the catalogue row of each event, and the
// plain words the card shows.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CORE_EVENTS, knownTrigger, triggerEntry, triggerText, UNKNOWN_TRIGGER, validateBundle, validateUpgrade, type Bundle, type Manifest } from "../contract/v0/validate.ts";
import { bundle, usesEvents } from "./kit.ts";

// A plugin with one automation kind "t" on `event`, subscribed to it.
function auto(event: string, scopes: string[], extra: (m: Record<string, any>) => void = () => {}): Bundle {
  const b = bundle({ name: "auto", scopes: ["gate.send", "events.subscribe", ...scopes], automation: true, events: { subscribes: [event] }, uses: usesEvents("auto", [event]) });
  const m = JSON.parse(b["manifest.json"]);
  m.store.kinds[0].approval.on.event = event;
  extra(m);
  return { ...b, "manifest.json": JSON.stringify(m) };
}
const codes = (b: Bundle) => validateBundle(b).errors.map((e) => `${e.code} ${e.path} ${e.message}`);

const VISIT = { type: "shop.visit", description: "A visit.", payloadSchema: { type: "object", properties: { contactId: { type: "string" }, kind: { type: "string" }, count: { type: "integer" }, paid: { type: "boolean" }, items: { type: "array" } }, required: ["contactId"] }, readScopes: ["crm.contacts.read"], contact: "contactId" };
const shop = { contractVersion: "0.7", name: "shop", version: "1.0.0", scopes: ["events.emit"], actions: [], events: { emits: [VISIT] } } as unknown as Manifest;

describe("the validator: an item's trigger is an event of the catalogue", () => {
  test("each core trigger event is accepted with crm.contacts.read", () => {
    for (const e of ["crm.contact.created", "crm.contact.tagged", "crm.contact.untagged", "crm.contact.field_changed"]) assert.deepEqual(codes(auto(e, ["crm.contacts.read"])), [], e);
  });

  test("a missing read scope is refused", () => {
    assert.ok(codes(auto("crm.contact.tagged", [])).some((c) => c.startsWith("manifest.scope-missing") && c.includes("crm.contacts.read")));
  });

  test("a core event with no trigger row is refused, naming the ones there are", () => {
    const errs = codes(auto("crm.contact.deleted", ["crm.contacts.read"]));
    assert.ok(errs.some((c) => /crm\.contact\.deleted is not a trigger event; the core's are crm\.contact\.created, crm\.contact\.updated, crm\.contact\.tagged, crm\.contact\.untagged, crm\.contact\.field_changed, crm\.contact\.unsubscribed, crm\.timeline\.appended, form\.sent/.test(c)), errs.join("\n"));
  });

  test("another plugin's event is accepted (checked at install and at the ask)", () => {
    assert.deepEqual(codes(auto("shop.visit", [])), []);
  });

  // Issue #322: cycle detection, not a ban, keeps an item from setting
  // itself off, so a plugin's own event about a contact is a trigger too.
  test("the plugin's own event declared with a contact is accepted; one without a contact is refused", () => {
    const own = auto("auto.visit", ["events.emit", "crm.contacts.read"], (m) => {
      m.events.emits = [{ ...VISIT, type: "auto.visit" }];
    });
    assert.deepEqual(codes(own), []);
    const bare = auto("auto.visit", ["events.emit", "crm.contacts.read"], (m) => {
      const { contact: _c, ...rest } = VISIT;
      m.events.emits = [{ ...rest, type: "auto.visit" }];
    });
    assert.ok(codes(bare).some((c) => /is this plugin's own event, and it does not declare it with a contact/.test(c)), codes(bare).join("\n"));
  });

  test("crm.timeline.appended as a trigger needs crm.contacts.read as well as crm.timeline.read", () => {
    assert.ok(codes(auto("crm.timeline.appended", ["crm.timeline.read"])).some((c) => c.startsWith("manifest.scope-missing") && c.includes("crm.contacts.read")));
    assert.deepEqual(codes(auto("crm.timeline.appended", ["crm.timeline.read", "crm.contacts.read"])), []);
  });

  test("an event with a contact needs a required string property and crm.contacts.read in readScopes", () => {
    const emit = (e: Record<string, unknown>) => {
      const b = bundle({ name: "shop", scopes: ["events.emit"], events: { emits: [e] } });
      return codes(b);
    };
    assert.deepEqual(emit(VISIT), []);
    assert.ok(emit({ ...VISIT, contact: "kind", payloadSchema: { ...VISIT.payloadSchema, required: [] } }).some((c) => c.startsWith("manifest.event-contact /events/emits/0/contact")));
    assert.ok(emit({ ...VISIT, readScopes: ["crm.timeline.read"] }).some((c) => c.startsWith("manifest.event-contact /events/emits/0/readScopes")));
  });

  test("per-item triggers: approval.on accepts { events, field } for one kind across multiple trigger events", () => {
    const multi = (events: string[], scopes: string[], opts: { subscribes?: string[]; flow?: boolean; fieldType?: string } = {}): Bundle => {
      const b = bundle({
        name: "auto",
        scopes: ["gate.send", ...(opts.subscribes ? ["events.subscribe"] : []), ...scopes],
        automation: true,
        ...(opts.subscribes ? { events: { subscribes: opts.subscribes } } : {}),
        uses: usesEvents("auto", [...events, ...(opts.subscribes ?? [])]),
      });
      const m = JSON.parse(b["manifest.json"]);
      const k = m.store.kinds[0];
      if (opts.fieldType) k.fields.find((f: { name: string }) => f.name === "trigger").type = opts.fieldType;
      k.approval.on = { events, field: "trigger" };
      if (opts.flow) {
        k.fields.push({ name: "flow", title: "Flow", type: "json", required: true });
        k.approval.flow = "flow";
      }
      return { ...b, "manifest.json": JSON.stringify(m) };
    };
    const core = ["form.sent", "crm.contact.tagged", "crm.contact.created", "email.clicked"];
    assert.deepEqual(codes(multi(core, ["crm.contacts.read", "forms.read"], { subscribes: core })), []);
    // A flow kind needs no events.subscribes.
    assert.deepEqual(codes(multi(core, ["crm.contacts.read", "forms.read"], { flow: true })), []);
    // Another plugin's event is accepted alongside core events.
    assert.deepEqual(codes(multi(["crm.contact.tagged", "shop.visit"], ["crm.contacts.read"], { subscribes: ["crm.contact.tagged", "shop.visit"] })), []);
    // A non-trigger core event in on.events is refused with its index.
    assert.ok(codes(multi(["crm.contact.tagged", "crm.contact.deleted"], ["crm.contacts.read"], { subscribes: ["crm.contact.tagged", "crm.contact.deleted"] })).some((c) => c.includes("/kinds/0/approval/on/events/1") && /is not a trigger event/.test(c)));
    // An own event it does not declare with a contact is refused.
    const own = multi(["crm.contact.tagged", "auto.visit"], ["crm.contacts.read", "events.emit"], { flow: true });
    assert.ok(codes(own).some((c) => c.includes("/kinds/0/approval/on/events/1") && /is this plugin's own event/.test(c)));
    // Missing subscription on a non-flow kind is refused.
    assert.ok(codes(multi(["crm.contact.tagged", "crm.contact.created"], ["crm.contacts.read"], { subscribes: ["crm.contact.tagged"] })).some((c) => c.includes("/kinds/0/approval/on/events/1") && /must subscribe to crm\.contact\.created/.test(c)));
    // Non-json field is refused.
    assert.ok(codes(multi(["crm.contact.tagged"], ["crm.contacts.read"], { flow: true, fieldType: "text" })).some((c) => c.includes("/kinds/0/approval/on/field") && /json/.test(c)));
    // Empty events list, duplicate events, and mixed shapes are refused by schema.
    assert.ok(codes(multi([], ["crm.contacts.read"], { flow: true })).length > 0);
    assert.ok(codes(multi(["crm.contact.tagged", "crm.contact.tagged"], ["crm.contacts.read"], { flow: true })).length > 0);
    const mixed = multi(["crm.contact.tagged"], ["crm.contacts.read"], { flow: true });
    const mixedM = JSON.parse(mixed["manifest.json"]);
    mixedM.store.kinds[0].approval.on = { event: "crm.contact.tagged", events: ["crm.contact.tagged"], field: "trigger" };
    assert.ok(codes({ ...mixed, "manifest.json": JSON.stringify(mixedM) }).length > 0);
    const wrongKey = JSON.parse(mixed["manifest.json"]);
    wrongKey.store.kinds[0].approval.on = { events: ["crm.contact.tagged"], filter: "trigger" };
    assert.ok(codes({ ...mixed, "manifest.json": JSON.stringify(wrongKey) }).length > 0);
    // Adding/removing an event in on.events or switching shapes on upgrade needs consent (changedStore).
    const v1 = multi(["form.sent"], ["crm.contacts.read", "forms.read"], { flow: true });
    const v2Raw = multi(["form.sent", "crm.contact.tagged"], ["crm.contacts.read", "forms.read"], { flow: true });
    const v2 = { ...v2Raw, "manifest.json": v2Raw["manifest.json"].replace('"version":"1.0.0"', '"version":"1.1.0"') };
    const up = validateUpgrade(v1, v2);
    assert.equal(up.ok, true, JSON.stringify(up.errors));
    assert.equal(up.changedStore, true);
    assert.equal(up.needsConsent, true);
    const v3 = { ...v1, "manifest.json": v1["manifest.json"].replace('"version":"1.0.0"', '"version":"1.2.0"') };
    const narrowed = validateUpgrade(v2, v3);
    assert.equal(narrowed.ok, true, JSON.stringify(narrowed.errors));
    assert.equal(narrowed.changedStore, true);
    assert.equal(narrowed.needsConsent, true);
    const fixedV1 = auto("form.sent", ["crm.contacts.read", "forms.read"]);
    const dynV2Raw = multi(["form.sent", "crm.contact.tagged"], ["crm.contacts.read", "forms.read"], { subscribes: ["form.sent", "crm.contact.tagged"] });
    const dynV2 = { ...dynV2Raw, "manifest.json": dynV2Raw["manifest.json"].replace('"version":"1.0.0"', '"version":"1.1.0"') };
    const switched = validateUpgrade(fixedV1, dynV2);
    assert.equal(switched.ok, true, JSON.stringify(switched.errors));
    assert.equal(switched.changedStore, true);
    assert.equal(switched.needsConsent, true);
  });
});

describe("the catalogue rows", () => {
  test("every core row with a trigger names its contact and words", () => {
    const rows = CORE_EVENTS.filter((e) => e.trigger).map((e) => e.type);
    assert.deepEqual(rows, ["crm.contact.created", "crm.contact.updated", "crm.contact.tagged", "crm.contact.untagged", "crm.contact.field_changed", "crm.contact.unsubscribed", "crm.timeline.appended", "form.sent", "email.clicked", "email.delivered", "email.bounced", "email.opened"]);
    // Issue #309: the email rows filter on the item whose email it is.
    assert.equal(triggerText({ event: "email.clicked", filter: { item: ["i-1"] } }), "someone clicks a link in an email of the item \"i-1\"");
    for (const t of rows) {
      const r = triggerEntry(t, [])!;
      assert.equal(r.contact, "contactId");
      assert.equal(r.emitter, "core");
      // Issue #322: every trigger names a contact, so every one needs
      // crm.contacts.read (a plugin may still get its own events with the
      // row's `own` scope alone).
      assert.ok(r.requires.includes("crm.contacts.read"), t);
    }
    assert.equal(triggerEntry("crm.contact.deleted", []), null);
    // Issue #322: the timeline row filters on the payload's own names.
    assert.deepEqual(triggerEntry("crm.timeline.appended", [])!.fields.map((f) => f.name), ["kind", "by"]);
    assert.deepEqual(triggerEntry("crm.timeline.appended", [])!.requires, ["crm.contacts.read", "crm.timeline.read"]);
  });

  test("a plugin row: its read scopes, its contact, its scalar payload properties", () => {
    assert.deepEqual(triggerEntry("shop.visit", [shop]), {
      type: "shop.visit",
      requires: ["crm.contacts.read"],
      contact: "contactId",
      fields: [{ name: "kind", type: "string" }, { name: "count", type: "number" }, { name: "paid", type: "boolean" }],
      emitter: "shop",
    });
    assert.equal(triggerEntry("shop.other", [shop]), null, "an event the emitter does not declare");
    assert.equal(triggerEntry("shop.visit", []), null, "an emitter not installed");
  });
});

describe("the card's plain words", () => {
  test("each event", () => {
    assert.equal(triggerText({ event: "crm.contact.created", filter: "*" }), "a contact is added");
    assert.equal(triggerText({ event: "crm.contact.tagged", filter: { tags: ["vip", "gold"] } }), 'the tag "vip" or "gold" is added to a contact');
    assert.equal(triggerText({ event: "crm.contact.untagged", filter: { tags: ["vip"] } }), 'the tag "vip" is removed from a contact');
    assert.equal(triggerText({ event: "crm.contact.tagged", filter: "*" }), "a tag is added to a contact");
    assert.equal(triggerText({ event: "crm.contact.field_changed", filter: { fields: ["shop.level"] } }), 'the field "shop.level" of a contact changes');
    assert.equal(triggerText({ event: "form.sent", filter: [{ path: "/join", plugin: "site" }] }), "someone sends the form on /join, published by plugin site");
    assert.equal(triggerText({ event: "form.sent", filter: "*" }), "someone sends any form on your site");
    assert.equal(triggerText({ event: "shop.visit", filter: { kind: ["class"], paid: [true] } }), 'plugin shop reports shop.visit about a contact, where kind is "class" and paid is true');
    assert.equal(triggerText({ event: "shop.visit", filter: "*" }), "plugin shop reports shop.visit about a contact");
  });

  test("anything else reads as unknown", () => {
    const unknown = [
      null,
      { event: "crm.contact.deleted", filter: "*" },
      { event: "crm.contact.tagged", filter: { fields: ["x"] } },
      { event: "crm.contact.tagged", filter: { tags: [] } },
      { event: "crm.contact.tagged", filter: { tags: ["a​b"] } },
      { event: "crm.contact.tagged", filter: { tags: [{}] } },
      { event: "crm.contact.created", filter: { tags: ["x"] } },
      { event: "core.secret", filter: "*" },
      { event: "shop.visit", filter: "*", plugin: "shop" },
      { event: "form.sent", filter: [{ path: "no-slash", plugin: "site" }] },
      { event: "Bad Event", filter: "*" },
    ];
    for (const t of unknown) {
      assert.equal(triggerText(t), UNKNOWN_TRIGGER, JSON.stringify(t));
      assert.equal(knownTrigger(t), false);
    }
  });
});
