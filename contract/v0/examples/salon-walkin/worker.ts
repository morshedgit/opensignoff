// Example plugin for contract v0 (acceptance demo 1 in CLAUDE.md). It is the
// valid bundle the contract tests start from. Imports are type-only, so the
// compiled module has no imports at all.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "crm.contacts.write" | "crm.timeline.write" | "events.emit" | "workflows.run" | "notify.contact";
type Ctx = PluginContext<Scopes>;

type CheckIn = { name: string; phone: string; email?: string; service: string; shade: string };
type VisitRow = { id: number; contact_id: string; name: string; service: string; shade: string; status: string; visited_at: string };

const MESSAGES = {
  aftercare: "Thanks for visiting! Keep your nails dry for the next few hours and use cuticle oil daily.",
  refill: "It has been a little over two weeks since your visit. Reply to book your refill.",
};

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

    async sendAftercare(input: { contactId: string }, ctx: Ctx) {
      const ticket = await ctx.env.NOTIFY.contact({ contactId: input.contactId, channel: "sms", body: MESSAGES.aftercare });
      return { approvalId: ticket.approvalId };
    },

    async sendRefillReminder(input: { contactId: string }, ctx: Ctx) {
      const ticket = await ctx.env.NOTIFY.contact({ contactId: input.contactId, channel: "sms", body: MESSAGES.refill });
      return { approvalId: ticket.approvalId };
    },
  },
} satisfies Plugin<Scopes>;
