// Compile-time checks for types.ts, run by `tsc` in `npm test`. Each line
// below an expect-error directive must fail to compile; if the types ever
// allow it, tsc reports an unused directive and the test run fails.
import type { ApprovalTicket, Plugin, PublishRefused, PluginContext, PluginEnv, UntrustedText } from "./types.ts";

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

// Contract 0.2: PAGES. Without either pages scope there is no PAGES binding.
declare const noPages: PluginEnv<"crm.contacts.write" | "forms.collect">;
// @ts-expect-error neither pages.manage nor pages.publish, so no PAGES binding
noPages.PAGES;
declare const manager: PluginEnv<"pages.manage">;
const draft = { path: "/holidays", title: "Holidays", html: "<p>Hi</p>" };
manager.PAGES.check(draft);
manager.PAGES.list();
// A take-down by someone other than an Owner or a Marketer is refused, so the
// answer must be checked.
export const takeDown: Promise<void | PublishRefused> = manager.PAGES.unpublish("/holidays");
// @ts-expect-error unpublish can answer with a refusal
export const notOnlyDone: Promise<void> = manager.PAGES.unpublish("/holidays");
// @ts-expect-error pages.manage cannot publish; requestPublish needs pages.publish
manager.PAGES.requestPublish(draft);
declare const publisher: PluginEnv<"pages.publish">;
// Publishing is gated: a ticket or the refusal's problems, never a result.
// pages.publish includes the manage methods.
export const publishTicket: Promise<ApprovalTicket | PublishRefused> = publisher.PAGES.requestPublish(draft);
// @ts-expect-error a refused publish has no ticket, so the answer must be checked
export const notOnlyTicket: Promise<ApprovalTicket> = publisher.PAGES.requestPublish(draft);
publisher.PAGES.unpublish("/holidays");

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
gated.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b", messageClass: "aftercare" });
// @ts-expect-error there is no purpose field: undeclared messages are marketing
gated.NOTIFY.contact({ contactId: "c1", channel: "sms", body: "b", purpose: "transactional" });

// Contract 0.4: contact fields need crm.fields.write.
declare const keeper: PluginEnv<"crm.fields.write">;
export const fieldValues: Promise<Readonly<Record<string, string | number | boolean>> | null> = keeper.CRM.getContactFields("c1");
keeper.CRM.setContactFields("c1", { nailShade: "coral", visits: 3, member: true, lastVisit: "2026-12-11", note: null });
// @ts-expect-error a field value is a string, a number, a boolean or null
keeper.CRM.setContactFields("c1", { nailShade: ["coral"] });
// @ts-expect-error crm.contacts.read does not grant contact fields
readOnly.CRM.setContactFields("c1", { nailShade: "coral" });

// Contract 0.4: segments need crm.segments.read, saving them crm.segments.write.
declare const counter: PluginEnv<"crm.segments.read">;
declare const segmenter: PluginEnv<"crm.segments.write">;
counter.CRM.countSegment({ all: [{ type: "tag", tag: "salon" }] });
// @ts-expect-error a plugin cannot ask who may get marketing
counter.CRM.countSegment("segment-id", { channel: "email" });
counter.CRM.countSegment("segment-id");
segmenter.CRM.saveSegment({ name: "Lapsed", rule: { all: [{ type: "event", source: "salon-walkin", kind: "salon.visit", when: "lastOlderThanDays", days: 30 }] } });
segmenter.CRM.listSegments();
// @ts-expect-error a segment rule is declarative: no SQL
segmenter.CRM.saveSegment({ name: "x", rule: { all: [{ type: "sql", where: "1" }] } });
// @ts-expect-error crm.segments.read does not grant saving segments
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
