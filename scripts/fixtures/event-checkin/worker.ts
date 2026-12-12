// event-checkin: the neutral sample plugin the tests use. It checks in
// visitors at an open day and follows up. It is the loader's real fixture and
// the valid bundle the contract tests start from. Its own tests are in tests/
// (not part of the bundle). Imports are type-only, so the compiled module has
// no imports at all.
//
// Follow-up: checkIn starts the manifest workflow "followUp": sleep 24 hours,
// ask to send the thank-you text, sleep 17 more days, ask to send the spring
// promo reminder. The run never waits for a sign-off: each text is its own
// notify.contact ticket, sent only if it is approved.
//
// Consent (contract 0.3): a visit counts as an enquiry, so checkIn records
// implied consent to text messages (crm.consent.write); the kernel sets how
// long it lasts from the Owner's settings. The thank-you is a transactional
// message class the Owner approves at install, so it needs no marketing
// consent; the reminder is marketing and relies on that implied consent. The
// kernel checks both when each ticket is made and again before sending.
//
// Run log: every action writes a readable line on the contact's timeline
// (crm.timeline.write); the kernel writes the workflow's steps to the plugin
// log.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "crm.contacts.write" | "crm.timeline.write" | "events.emit" | "workflows.run" | "notify.contact" | "crm.consent.write";
type Ctx = PluginContext<Scopes>;

type CheckIn = { name: string; phone: string; email?: string; session: string; interest: string };
type VisitRow = { id: number; contact_id: string; name: string; session: string; interest: string; status: string; visited_at: string };

const MESSAGES = {
  thanks: "Thanks for coming to our open day! Your welcome pack has the slides from the talk.",
  reminder: "Our spring promo ends soon. Reply to book your place.",
};

// Asks for sign-off on one text and notes it on the contact's timeline. The
// kernel adds its own "Sent via ..." entry only if the text is actually sent.
async function prepare(ctx: Ctx, contactId: string, which: keyof typeof MESSAGES, label: string) {
  // Only the thank-you is a declared transactional class; the reminder is marketing.
  const r = await ctx.env.NOTIFY.contact({ contactId, channel: "sms", body: MESSAGES[which], ...(which === "thanks" ? { messageClass: "thanks" } : {}) });
  await ctx.env.CRM.appendHistory(contactId, { kind: `visit.${which}_prepared`, summary: `${label} prepared; it waits for approval ${r.approvalId} before it is sent`, data: { approvalId: r.approvalId } });
  return { approvalId: r.approvalId, status: r.status };
}

export default {
  actions: {
    async checkIn(input: CheckIn, ctx: Ctx) {
      // Input came from the front desk form: stored as data, never interpreted.
      const { contact } = await ctx.env.CRM.upsertContact({ phone: input.phone, email: input.email, name: input.name, tags: ["visitor"] });
      const visitedAt = new Date().toISOString();
      const visit = ctx.sql
        .exec<{ id: number }>(
          "INSERT INTO visits (contact_id, name, session, interest, visited_at, status) VALUES (?, ?, ?, ?, ?, 'waiting') RETURNING id",
          contact.id,
          input.name,
          input.session,
          input.interest,
          visitedAt,
        )
        .one();
      await ctx.env.CRM.appendHistory(contact.id, { kind: "visit", summary: `Visit: ${input.session}, interested in ${input.interest}`, data: { visitId: visit.id }, at: visitedAt });
      await ctx.env.CRM.recordImpliedConsent({ contactId: contact.id, channel: "sms", reason: "enquiry", at: visitedAt });
      await ctx.env.EVENTS.emit("event-checkin.checked_in", { contactId: contact.id, visitId: visit.id });
      const { instanceId } = await ctx.env.WORKFLOWS.start("followUp", { contactId: contact.id }, { key: `visit-${visit.id}` });
      return { visitId: visit.id, contactId: contact.id, workflow: instanceId };
    },

    listVisits(input: { limit?: number }, ctx: Ctx) {
      const rows = ctx.sql.exec<VisitRow>("SELECT * FROM visits ORDER BY visited_at DESC LIMIT ?", input.limit ?? 50).toArray();
      return {
        rows: rows.map((r) => ({ id: r.id, contactId: r.contact_id, name: r.name, session: r.session, interest: r.interest, status: r.status, visitedAt: r.visited_at })),
      };
    },

    visitStats(_input: {}, ctx: Ctx) {
      const today = new Date().toISOString().slice(0, 10);
      const { n } = ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM visits WHERE substr(visited_at, 1, 10) = ?", today).one();
      return { today: n };
    },

    setVisitStatus(input: { id: number; to: string }, ctx: Ctx) {
      const { rowsWritten } = ctx.sql.exec("UPDATE visits SET status = ? WHERE id = ?", input.to, input.id);
      return { updated: rowsWritten > 0 };
    },

    sendThanks(input: { contactId: string }, ctx: Ctx) {
      return prepare(ctx, input.contactId, "thanks", "Thank-you text");
    },

    sendReminder(input: { contactId: string }, ctx: Ctx) {
      return prepare(ctx, input.contactId, "reminder", "Promo reminder");
    },
  },
} satisfies Plugin<Scopes>;
