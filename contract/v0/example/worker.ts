// notes: the contract's example plugin (get_contract returns it).
// - It declares one kind, "note", in the store: an email (subject, HTML,
//   plain text) and who it goes to (audience: contact ids, or a search such
//   as { "tags": ["news"] }). The app and AI clients list, read, save and
//   delete notes with the generic store tools; this plugin keeps no copy.
// - The kind declares `approval`, so a note sends nothing until an Owner or
//   a Marketer approves it. `ask` asks; the card lists the subject and the
//   text and shows the `samples` View: the email for a few recipients.
// - `send` sends an approved note: one email per person, rendered here with
//   their own name. The kernel refuses anyone the note was not approved for,
//   and a second email to the same person, and checks consent for each.
// Imports are type-only, so the compiled module has no imports at all.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "crm.contacts.read" | "gate.send";
type Ctx = PluginContext<Scopes>;
type Note = { subject: string; html: string; text: string };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// The note for one person: "Hi Ann," before the note's own text.
function render(note: Note, first: string | null) {
  const hi = first ? `Hi ${first},` : "Hi,";
  return { subject: note.subject, html: `<p>${esc(hi)}</p>${note.html}`, text: `${hi}\n\n${note.text}` };
}

async function firstName(ctx: Ctx, contactId: string): Promise<string | null> {
  const c = await ctx.env.CRM.getContact(contactId);
  return c?.name ? c.name.text.trim().split(/\s+/)[0] : null;
}

async function note(ctx: Ctx, id: string): Promise<Note> {
  const n = await ctx.env.STORE.get("notes.note", id);
  if (!n) throw new Error("No note has that id.");
  return n.data as Note;
}

export default {
  actions: {
    async ask(input: { id: string }, ctx: Ctx) {
      const ticket = await ctx.env.GATE.ask({ item: input.id });
      return { approvalId: ticket.approvalId, note: "It waits for an Owner or a Marketer in the inbox." };
    },
    async send(input: { id: string }, ctx: Ctx) {
      const status = await ctx.env.GATE.status(input.id);
      if (status?.state !== "active") throw new Error("This note is not approved. Ask for approval first.");
      const n = await note(ctx, input.id);
      let sent = 0;
      // Keep each call short: at most 100 emails a call; press Send again for the rest.
      for (const to of status.unsent.slice(0, 100)) {
        const r = await ctx.env.GATE.send({ under: input.id, to, ...render(n, await firstName(ctx, to)) });
        if (r.status === "sent" || r.status === "queued") sent++;
      }
      return { sent, left: Math.max(0, status.unsent.length - 100) };
    },
    // The View on the approval card: the email as the first three people get it.
    async samples(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return { html: "<p>Open a note to see it.</p>" };
      const n = await note(ctx, input.id);
      const status = await ctx.env.GATE.status(input.id);
      const parts: string[] = [];
      for (const to of (status?.unsent ?? []).slice(0, 3)) parts.push(`<section style="border-bottom:1px solid var(--os-border);padding:1em">${render(n, await firstName(ctx, to)).html}</section>`);
      return { html: parts.length ? parts.join("") : render(n, "Ann").html };
    },
  },
} satisfies Plugin<Scopes>;
