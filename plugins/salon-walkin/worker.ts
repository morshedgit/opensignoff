// salon-walkin: acceptance demo 1 in CLAUDE.md, written by hand on contract
// v0. "People drop in for nails and I have no way to add them and follow up."
// It is the loader's real fixture, the valid bundle the contract tests start
// from, and the target the plugin builder should be able to produce. Its own
// tests are in tests/ (not part of the bundle). Imports are type-only, so the
// compiled module has no imports at all.
//
// Follow-up: checkIn starts the manifest workflow "aftercare": sleep 24
// hours, prepare the aftercare text, sleep 17 more days, prepare the refill
// reminder. The run never waits for a sign-off (owner decision 2026-12-02,
// "Count from the visit"), so the reminder is prepared 18 days after the
// visit whatever happened to the aftercare text.
//
// Automation (contract 0.4, issue #167): the manifest declares the
// follow-up as automation "followUp" (trigger checkIn, workflow aftercare,
// both exact texts). Until an Owner or a Marketer turns it on, each text is
// its own notify.contact ticket, sent only if it is approved. Once it is on,
// the kernel sends each text from the workflow's steps at once, under that
// one approval, still checking consent and the limits. A text sent any other
// way (sendAftercare run from the shell) still gets its own ticket.
//
// Consent (contract 0.3): a visit is a purchase, so checkIn records implied
// consent to text messages (crm.consent.write); the kernel sets how long it
// lasts from the Owner's settings. The aftercare text is a transactional
// message class the Owner approves at install, so it needs no marketing
// consent; the refill reminder is marketing and relies on that implied
// consent. The kernel checks both when each ticket is made and again before
// sending.
//
// Run log: every action writes a readable line on the contact's timeline
// (crm.timeline.write); the kernel writes the workflow's steps to the plugin
// log.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "crm.contacts.write" | "crm.timeline.write" | "events.emit" | "workflows.run" | "notify.contact" | "crm.consent.write";
type Ctx = PluginContext<Scopes>;

type CheckIn = { name: string; phone: string; email?: string; service: string; shade: string };
type VisitRow = { id: number; contact_id: string; name: string; service: string; shade: string; status: string; visited_at: string };

const MESSAGES = {
  aftercare: "Thanks for visiting! Keep your nails dry for the next few hours and use cuticle oil daily.",
  refill: "It has been a little over two weeks since your visit. Reply to book your refill.",
};

// Sends one text under the follow-up automation, or asks for sign-off on
// it, and notes which on the contact's timeline. The kernel adds its own
// "Sent via ..." entry only if the text is actually sent.
async function prepare(ctx: Ctx, contactId: string, which: keyof typeof MESSAGES, label: string) {
  // Only aftercare is a declared transactional class; the reminder is marketing.
  const r = await ctx.env.NOTIFY.contact({ contactId, channel: "sms", body: MESSAGES[which], automation: "followUp", ...(which === "aftercare" ? { messageClass: "aftercare" } : {}) });
  const summary =
    r.status === "pending_approval"
      ? `${label} prepared; it waits for approval ${r.approvalId} before it is sent`
      : r.status === "sent"
        ? `${label} sent by the follow-up automation (approval ${r.approvalId})`
        : `${label} not sent by the follow-up automation: ${r.reason ?? "no reason given"}`;
  await ctx.env.CRM.appendHistory(contactId, { kind: `salon.${which}_${r.status === "pending_approval" ? "prepared" : r.status}`, summary, data: { approvalId: r.approvalId } });
  return { approvalId: r.approvalId, status: r.status };
}

export default {
  actions: {
    async checkIn(input: CheckIn, ctx: Ctx) {
      // Input came from the front desk form: stored as data, never interpreted.
      const { contact } = await ctx.env.CRM.upsertContact({ phone: input.phone, email: input.email, name: input.name, tags: ["walk-in"] });
      const visitedAt = new Date().toISOString();
      const visit = ctx.sql
        .exec<{ id: number }>(
          "INSERT INTO visits (contact_id, name, service, shade, visited_at, status) VALUES (?, ?, ?, ?, ?, 'waiting') RETURNING id",
          contact.id,
          input.name,
          input.service,
          input.shade,
          visitedAt,
        )
        .one();
      await ctx.env.CRM.appendHistory(contact.id, { kind: "salon.visit", summary: `Walk-in: ${input.service}, shade ${input.shade}`, data: { visitId: visit.id }, at: visitedAt });
      await ctx.env.CRM.recordImpliedConsent({ contactId: contact.id, channel: "sms", reason: "purchase", at: visitedAt });
      await ctx.env.EVENTS.emit("salon-walkin.checked_in", { contactId: contact.id, visitId: visit.id });
      const { instanceId } = await ctx.env.WORKFLOWS.start("aftercare", { contactId: contact.id }, { key: `visit-${visit.id}` });
      return { visitId: visit.id, contactId: contact.id, workflow: instanceId };
    },

    listVisits(input: { limit?: number }, ctx: Ctx) {
      const rows = ctx.sql.exec<VisitRow>("SELECT * FROM visits ORDER BY visited_at DESC LIMIT ?", input.limit ?? 50).toArray();
      return {
        rows: rows.map((r) => ({ id: r.id, contactId: r.contact_id, name: r.name, service: r.service, shade: r.shade, status: r.status, visitedAt: r.visited_at })),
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

    sendAftercare(input: { contactId: string }, ctx: Ctx) {
      return prepare(ctx, input.contactId, "aftercare", "Aftercare text");
    },

    sendRefillReminder(input: { contactId: string }, ctx: Ctx) {
      return prepare(ctx, input.contactId, "refill", "Refill reminder");
    },
  },
} satisfies Plugin<Scopes>;
