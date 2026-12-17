// Compile-time checks for types.ts, run by `tsc` in `npm test`. Each line
// below an expect-error directive must fail to compile; if the types ever
// allow it, tsc reports an unused directive and the test run fails.
import type { ApprovalTicket, ContactSearchResult, MediaFile, Plugin, PluginContext, PluginEnv, SendResult, ShareLink, UntrustedText } from "./types.ts";

declare const readOnly: PluginEnv<"crm.contacts.read">;
readOnly.CRM.getContact("c1");
export const found: Promise<ContactSearchResult> = readOnly.CRM.searchContacts({ tags: ["newsletter"], fields: [{ field: "shop.level", is: "gold" }], event: { kind: "shop.order", withinDays: 30 } });
// @ts-expect-error a search is declarative: no SQL
readOnly.CRM.searchContacts({ where: "1" });
// @ts-expect-error crm.contacts.read does not grant upsertContact
readOnly.CRM.upsertContact({ email: "a@example.com" });
// @ts-expect-error no gate scope, so no GATE binding
readOnly.GATE;

declare const sender: PluginEnv<"gate.send" | "http.write">;
// Asking returns a ticket; a send goes under an approved item, to one contact.
export const ticket: Promise<ApprovalTicket> = sender.GATE.ask({ item: "campaign-1" });
export const one: Promise<SendResult> = sender.GATE.send({ under: "campaign-1", to: "c1", subject: "Hi Ann", html: "<p>Hi Ann</p>", text: "Hi Ann" });
export const sent: Promise<ApprovalTicket> = sender.HTTP.send({ url: "https://api.example.com/x", method: "POST", purpose: "p" });
// @ts-expect-error a send names the approved item it goes under
sender.GATE.send({ to: "c1", subject: "s", html: "<p>Hi</p>", text: "Hi" });
// @ts-expect-error one contact per send
sender.GATE.send({ under: "campaign-1", to: ["c1"], subject: "s", html: "<p>Hi</p>", text: "Hi" });
// @ts-expect-error gate.send does not grant publishing
sender.GATE.publish({ path: "/x", title: "x", html: "<p>x</p>" });

declare const publisher: PluginEnv<"gate.publish">;
export const page: Promise<ApprovalTicket> = publisher.GATE.publish({ path: "/spring", title: "Spring", html: "<h1>Spring</h1><script>1</script>", css: "h1{color:red}", form: { consentText: "Email me", tags: ["spring"] } });
// @ts-expect-error gate.publish does not grant sending
publisher.GATE.send({ under: "campaign-1", to: "c1", subject: "s", html: "", text: "" });

// Added since 0.7 (issue #350): a share item hands out links to approved files.
declare const sharer: PluginEnv<"gate.share">;
export const shareTicket: Promise<ApprovalTicket> = sharer.GATE.ask({ item: "download-1" });
export const link: Promise<ShareLink> = sharer.GATE.shareLink("download-1", "f1");
// @ts-expect-error gate.share does not grant sending email
sharer.GATE.send({ under: "download-1", to: "c1", subject: "s", html: "<p>Hi</p>", text: "Hi" });
// @ts-expect-error a link names the item and the file
sharer.GATE.shareLink("download-1");
// @ts-expect-error gate.send does not grant links
sender.GATE.shareLink("campaign-1", "f1");

declare const asker: PluginEnv<"approvals.request">;
asker.APPROVALS.request({ title: "Designs", items: [], approver: { userId: "u1" } });
// @ts-expect-error an outside contact cannot be the approver (that would message them without sign-off)
asker.APPROVALS.request({ title: "Designs", items: [], approver: { contactId: "c1" } });

declare const writer: PluginEnv<"store.write">;
writer.STORE.save("shop.template", { name: "Spring", data: { html: "<p>Hi</p>" } });
// @ts-expect-error no scope grants a PAGES binding
writer.PAGES;

declare const keeper: PluginEnv<"crm.fields.write">;
export const fieldValues: Promise<Readonly<Record<string, string | number | boolean>> | null> = keeper.CRM.getContactFields("c1");
keeper.CRM.setContactFields("c1", { interests: "spring promo", visits: 3, member: true, lastVisit: "2026-12-11", note: null });
// @ts-expect-error a field value is a string, a number, a boolean or null
keeper.CRM.setContactFields("c1", { interests: ["spring promo"] });
// @ts-expect-error crm.contacts.read does not grant contact fields
readOnly.CRM.setContactFields("c1", { interests: "spring promo" });

declare const consenter: PluginEnv<"crm.consent.write">;
consenter.CRM.recordConsent({ contactId: "c1", channel: "email", purpose: "marketing", text: "Yes, email me offers.", source: "signup-hook" });
consenter.CRM.withdrawConsent({ contactId: "c1", channel: "email", purpose: "marketing", source: "signup-hook" });
consenter.CRM.upsertContact({ email: "ann@example.com" });
// @ts-expect-error email is the only channel consent is kept for
consenter.CRM.recordConsent({ contactId: "c1", channel: "sms", purpose: "marketing", text: "Yes", source: "hook" });
// @ts-expect-error recordConsent needs the exact text the person agreed to
consenter.CRM.recordConsent({ contactId: "c1", channel: "email", purpose: "marketing", source: "hook" });
// @ts-expect-error reading contacts does not grant recording consent
readOnly.CRM.recordConsent;

declare const reporter: PluginEnv<"activity.report">;
export const handle: Promise<string> = reporter.ACTIVITY.start({ title: "Import", total: 240, item: "thing-1" });
reporter.ACTIVITY.progress("h1", { done: 120, message: "Half way" });
reporter.ACTIVITY.finish("h1", { ok: false, message: "The partner refused the file" });
// @ts-expect-error finish says whether the work went well
reporter.ACTIVITY.finish("h1", { message: "Done" });
// @ts-expect-error activity.report grants no other stub
reporter.CRM;

declare const library: PluginEnv<"media.read">;
export const files: Promise<{ files: MediaFile[]; next: string | null }> = library.MEDIA.list({ text: "menu", type: "image", limit: 20 });
library.MEDIA.get("f1");
// @ts-expect-error media.read does not grant import
library.MEDIA.import({ url: "https://cdn.example.com/a.png" });

declare const importer: PluginEnv<"media.import">;
export const copied: Promise<MediaFile> = importer.MEDIA.import({ url: "https://cdn.example.com/a.png", name: "a.png" });
// @ts-expect-error media.import does not grant reading the list
importer.MEDIA.list();

declare const tagger: PluginEnv<"media.fields">;
export const fileValues: Promise<Readonly<Record<string, string | number | boolean | readonly string[]>> | null> = tagger.MEDIA.getFileFields("f1");
tagger.MEDIA.setFileFields("f1", { alt: "A red door", tags: ["door", "red"], width: 800, note: null });
// @ts-expect-error media.fields does not grant reading the list
tagger.MEDIA.list();
// @ts-expect-error a value is text, a number, true or false, or a list of tags
tagger.MEDIA.setFileFields("f1", { alt: { text: "A red door" } });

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
