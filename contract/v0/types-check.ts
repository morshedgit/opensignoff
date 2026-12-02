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
