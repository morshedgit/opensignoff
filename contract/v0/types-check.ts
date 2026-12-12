// Compile-time checks for types.ts, run by `tsc` in `npm test`. Each line
// below an expect-error directive must fail to compile; if the types ever
// allow it, tsc reports an unused directive and the test run fails.
import type { ApprovalTicket, Plugin, PluginContext, PluginEnv, UntrustedText } from "./types.ts";

declare const readOnly: PluginEnv<"crm.contacts.read">;
readOnly.CRM.getContact("c1");
// @ts-expect-error crm.contacts.read does not grant upsertContact
readOnly.CRM.upsertContact({ email: "a@example.com" });
// @ts-expect-error no notify scope, so no NOTIFY binding
readOnly.NOTIFY;

declare const teamOnly: PluginEnv<"notify.team">;
teamOnly.NOTIFY.team({ title: "t", body: "b" });
// @ts-expect-error notify.team does not grant messaging contacts
teamOnly.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b" });

declare const gated: PluginEnv<"notify.contact" | "http.write" | "http.read">;
// Gated methods return a ticket, not a result.
export const ticket: Promise<ApprovalTicket> = gated.NOTIFY.contact({ contactId: "c1", channel: "email", body: "b" });
export const sent: Promise<ApprovalTicket> = gated.HTTP.send({ url: "https://api.example.com/x", method: "POST", purpose: "p" });

declare const asker: PluginEnv<"approvals.request">;
asker.APPROVALS.request({ title: "Designs", items: [], approver: { userId: "u1" } });
// @ts-expect-error an outside contact cannot be the approver (that would message them without sign-off)
asker.APPROVALS.request({ title: "Designs", items: [], approver: { contactId: "c1" } });

// Contract 0.6: there is no PAGES binding; a page is a thing in the store.
declare const writer: PluginEnv<"store.write">;
// @ts-expect-error no scope grants a PAGES binding
writer.PAGES;
writer.STORE.save("page", { name: "Spring promo", data: { path: "/spring", title: "Spring promo", html: "<p>Hi</p>" } });
// @ts-expect-error there is no automation field and no inline template
gated.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b", automation: "followUp" });

// Contract 0.3: implied consent needs crm.consent.write; there is no way to
// write express consent or a withdrawal.
declare const consenter: PluginEnv<"crm.consent.write">;
consenter.CRM.recordImpliedConsent({ contactId: "c1", channel: "sms", reason: "purchase" });
// @ts-expect-error a plugin cannot choose the expiry; the Owner's settings do
consenter.CRM.recordImpliedConsent({ contactId: "c1", channel: "sms", reason: "purchase", expiresAt: "2030-01-01T00:00:00Z" });
// @ts-expect-error a plugin cannot record express consent
consenter.CRM.recordImpliedConsent({ contactId: "c1", channel: "sms", reason: "express" });
// @ts-expect-error crm.contacts.write does not grant recording consent
readOnly.CRM.recordImpliedConsent({ contactId: "c1", channel: "sms", reason: "purchase" });
// A message names a declared class; it cannot set its purpose itself.
gated.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b", messageClass: "receipt" });
// @ts-expect-error there is no purpose field: undeclared messages are marketing
gated.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b", purpose: "transactional" });

// Contract 0.4: contact fields need crm.fields.write.
declare const keeper: PluginEnv<"crm.fields.write">;
export const fieldValues: Promise<Readonly<Record<string, string | number | boolean>> | null> = keeper.CRM.getContactFields("c1");
keeper.CRM.setContactFields("c1", { interests: "spring promo", visits: 3, member: true, lastVisit: "2026-12-11", note: null });
// @ts-expect-error a field value is a string, a number, a boolean or null
keeper.CRM.setContactFields("c1", { interests: ["spring promo"] });
// @ts-expect-error crm.contacts.read does not grant contact fields
readOnly.CRM.setContactFields("c1", { interests: "spring promo" });

// Contract 0.4: segments need crm.segments.read. A plugin saves a segment as
// a thing in the store (store.write), not through CRM.
declare const counter: PluginEnv<"crm.segments.read">;
counter.CRM.countSegment({ all: [{ type: "tag", tag: "newsletter" }] });
// @ts-expect-error a plugin cannot ask who may get marketing
counter.CRM.countSegment("segment-id", { channel: "email" });
counter.CRM.countSegment("segment-id");
counter.CRM.listSegments();
// @ts-expect-error a segment rule is declarative: no SQL
counter.CRM.countSegment({ all: [{ type: "sql", where: "1" }] });
// @ts-expect-error contract 0.6 removed saving segments through CRM
counter.CRM.saveSegment({ name: "x", rule: { all: [{ type: "tag", tag: "a" }] } });
// @ts-expect-error crm.contacts.read does not grant segments
readOnly.CRM.listSegments();

declare const none: PluginEnv<never>;
// @ts-expect-error a plugin with no scopes has no stubs
none.CRM;

// Untrusted text is not a string.
declare const comment: UntrustedText;
// @ts-expect-error UntrustedText must be unwrapped on purpose
export const asString: string = comment;
export const unwrapped: string = comment.text;

// A plugin cannot use a stub its scope list does not grant.
export const bad = {
  actions: {
    async run(_input: {}, ctx: PluginContext<"crm.contacts.read">) {
      // @ts-expect-error crm.contacts.read has no appendHistory
      await ctx.env.CRM.appendHistory("c1", { kind: "k", summary: "s" });
    },
  },
} satisfies Plugin<"crm.contacts.read">;
